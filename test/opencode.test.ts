import assert from "node:assert/strict";
import { test } from "node:test";
import { makeTempDir } from "./helpers/tmp.ts";
import { buildOpencodeConfig, parseOpencodeLine, sandboxKeyEnv } from "../src/agent/opencode.ts";
import { kidMessageForAgentEvent } from "../src/progress/events.ts";
import { TEST_CONFIG } from "./helpers/fakeLlm.ts";

test("configuration OpenCode verrouillée : pas de web, pas de MCP, clé factice", () => {
  const config = buildOpencodeConfig(TEST_CONFIG) as any;
  assert.equal(config.permission.webfetch, "deny");
  assert.equal(config.tools.webfetch, false);
  assert.deepEqual(config.mcp, {});
  assert.equal(config.share, "disabled");
  assert.equal(config.provider.test.options.apiKey, "{env:JUEGO_LLM_KEY_TEST}");
  assert.deepEqual(Object.keys(config.provider.test.models).sort(), ["grand", "moyen"]);
  assert.equal(sandboxKeyEnv({ id: "mon-fournisseur", baseUrl: "https://x", apiKeyEnv: "K" }), "JUEGO_LLM_KEY_MON_FOURNISSEUR");
});

test("lecture tolérante du flux NDJSON d'OpenCode", () => {
  assert.deepEqual(parseOpencodeLine('{"type":"text","part":{"text":"Fini"}}'), { kind: "text", text: "Fini" });
  const tool = parseOpencodeLine('{"type":"tool_use","part":{"tool":"write","state":{"status":"completed","input":{"filePath":"lib/core/code.dart"}}}}');
  assert.deepEqual(tool, { kind: "tool", tool: "write", target: "lib/core/code.dart", status: "completed" });
  assert.deepEqual(parseOpencodeLine('{"type":"step_finish","part":{"tokens":{"input":100,"output":20}}}'), { kind: "step", tokensIn: 100, tokensOut: 20, cost: undefined });
  assert.equal(parseOpencodeLine("texte libre"), undefined);
});

test("activité de l'agent traduite en phrases d'enfant", () => {
  assert.equal(kidMessageForAgentEvent({ kind: "tool", tool: "write", target: "lib/core/rules.dart" }), "J'écris les règles du jeu");
  assert.equal(kidMessageForAgentEvent({ kind: "tool", tool: "bash", target: "flutter test" }), "Je vérifie que tout marche");
});

test("la sandbox de vérification refuse tout le réseau, pas celle de l'agent", async () => {
  const { Sbx } = await import("../src/sandbox/sbx.ts");
  const { FakeSandboxRunner } = await import("./helpers/fakeSandbox.ts");
  const runner = new FakeSandboxRunner({} as never);
  const sbx = new Sbx(runner, { command: "sbx", flutterKit: "./kit", agentWorkload: "opencode", verifyWorkload: "shell" });
  const dir = makeTempDir("juego-sbx-");
  await (await import("node:child_process")).execFileSync("git", ["init", "-q", dir]);
  await sbx.createAgentSandbox("agent-1", dir, ["api.exemple.com:443"]);
  await sbx.createVerifySandbox("verif-1", dir);
  const [agent, verify] = runner.commands.filter((c) => c[1] === "create");
  assert.ok(!agent!.includes("--deny-network"));
  assert.equal(verify![verify!.indexOf("--deny-network") + 1], "**");
});

test("la sandbox de l'agent ne garde que les destinations de la configuration", async () => {
  const { Sbx } = await import("../src/sandbox/sbx.ts");
  const { FakeSandboxRunner } = await import("./helpers/fakeSandbox.ts");
  const runner = new FakeSandboxRunner({} as never);
  runner.kitHosts = ["openrouter.ai:443", "api.openai.com:443", "*.opencode.ai:443", "*.exemple.com:443", "**"];
  const sbx = new Sbx(runner, { command: "sbx", flutterKit: "./kit", agentWorkload: "opencode", verifyWorkload: "shell" });
  const dir = makeTempDir("juego-sbx-");
  (await import("node:child_process")).execFileSync("git", ["init", "-q", dir]);
  // Un fournisseur présent dans la liste du kit, un autre couvert par un motif.
  await sbx.createAgentSandbox("agent-1", dir, ["api.openai.com:443", "llm.exemple.com:443"]);
  const rules = runner.commands.filter((c) => c[1] === "policy" && c[2] !== "ls").map((c) => [c[2], c.at(-1)]);
  assert.deepEqual(rules, [
    ["allow", "api.openai.com:443,llm.exemple.com:443"],
    ["deny", "openrouter.ai:443,*.opencode.ai:443"],
  ]);
});
