import assert from "node:assert/strict";
import { test } from "node:test";
import { makeTempDir } from "./helpers/tmp.ts";
import { agentAllowedHosts, buildOpencodeConfig, parseOpencodeLine, sandboxKeyEnv } from "../src/agent/opencode.ts";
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

test("modèle local : adresse vue de la sandbox, port autorisé, clé transmise ; une clé distante reste factice", () => {
  const withUrl = (baseUrl: string) => ({ ...TEST_CONFIG, llm: { ...TEST_CONFIG.llm, providers: [{ id: "test", baseUrl, apiKeyEnv: "K" }] } });
  for (const address of ["127.0.0.1", "localhost", "[::1]"]) {
    const config = withUrl(`http://${address}:8080/v1`);
    const options = (buildOpencodeConfig(config, { K: "cle-locale" }) as any).provider.test.options;
    assert.deepEqual(options, { baseURL: "http://host.docker.internal:8080/v1", apiKey: "cle-locale" });
    assert.ok(agentAllowedHosts(config).includes("localhost:8080"));
  }
  const remote = withUrl("https://127.exemple.com/v1");
  const options = (buildOpencodeConfig(remote, { K: "cle-distante" }) as any).provider.test.options;
  assert.deepEqual(options, { baseURL: "https://127.exemple.com/v1", apiKey: "{env:JUEGO_LLM_KEY_TEST}" });
  assert.ok(agentAllowedHosts(remote).includes("127.exemple.com:443"));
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

async function restrict(allowedHosts: string[], kitHosts: string[], policyOutput?: string) {
  const { Sbx } = await import("../src/sandbox/sbx.ts");
  const { FakeSandboxRunner } = await import("./helpers/fakeSandbox.ts");
  const runner = new FakeSandboxRunner({} as never);
  runner.kitHosts = kitHosts;
  runner.policyOutput = policyOutput;
  const sbx = new Sbx(runner, { command: "sbx", flutterKit: "./kit", agentWorkload: "opencode", verifyWorkload: "shell" });
  const dir = makeTempDir("juego-sbx-");
  (await import("node:child_process")).execFileSync("git", ["init", "-q", dir]);
  await sbx.createAgentSandbox("agent-1", dir, allowedHosts);
  return runner.commands.filter((c) => c[1] === "policy" && c[2] !== "ls").map((c) => [c[2], c.at(-1)]);
}

test("la sandbox de l'agent ne garde que les destinations de la configuration", async () => {
  const rules = await restrict(["api.openai.com:443"], ["openrouter.ai:443", "api.openai.com:443", "api.openai.com:80", "*.opencode.ai:443"]);
  assert.deepEqual(rules, [
    ["allow", "api.openai.com:443"],
    ["deny", "openrouter.ai:443,api.openai.com:80,*.opencode.ai:443"],
  ]);
});

test("ce que la configuration ouvre par motif ou sans port n'est pas refusé", async () => {
  const rules = await restrict(["*.github.com:443", "pub.dev"], ["api.github.com:443", "pub.dev:443", "github.com:443"]);
  assert.deepEqual(rules.at(-1), ["deny", "github.com:443"]);
});

test("une autorisation plus large que la configuration arrête la fabrication", async () => {
  for (const [host, broader] of [
    ["mien.openai.azure.com:443", "*.openai.azure.com:443"],
    ["registry.npmjs.org:443", "registry.npmjs.org"],
    ["api.exemple.com:443", "**"],
    ["*.exemple.com:443", "**.exemple.com:443"],
    ["pub.dev", "*.dev:443"],
  ] as const) {
    await assert.rejects(restrict([host], [broader]), /plus large que la configuration/, broader);
  }
  // Ajoutée à la configuration, elle est acceptée.
  await restrict(["mien.openai.azure.com:443", "*.openai.azure.com:443"], ["*.openai.azure.com:443"]);
});

test("une politique réseau au format inattendu arrête la fabrication", async () => {
  const rule = { resource_type: "network", decision: "allow", resources: ["api.exemple.com:443"] };
  for (const output of [
    "pas du JSON",
    JSON.stringify({}),
    JSON.stringify({ rules: [] }),
    JSON.stringify({ rules: [{ type: "network", action: "allow", resources: rule.resources }] }),
    JSON.stringify({ rules: [{ ...rule, decision: "ALLOW" }] }),
    JSON.stringify({ rules: [{ ...rule, resource_type: "net" }] }),
  ]) {
    await assert.rejects(restrict(["api.exemple.com:443"], [], output), /politique réseau/i, output);
  }
});
