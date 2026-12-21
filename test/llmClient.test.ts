import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { Budget, BudgetExceededError, LlmClient, parseJsonLoose } from "../src/llm/client.ts";
import { TEST_CONFIG, fakeLlm } from "./helpers/fakeLlm.ts";

test("routage : chaque rôle utilise le modèle de son niveau", async () => {
  const calls: Array<{ model: string; messages: unknown[] }> = [];
  const llm = fakeLlm(["ok"], calls);
  await llm.chat("interviewer", [{ role: "user", content: "x" }]);
  await llm.chat("developer", [{ role: "user", content: "x" }]);
  await llm.chat("guardian", [{ role: "user", content: "x" }]);
  assert.deepEqual(calls.map((c) => c.model), ["petit", "grand", "moyen"]);
});

test("JSON invalide puis corrigé : l'erreur est renvoyée au modèle", async () => {
  const calls: Array<{ model: string; messages: unknown[] }> = [];
  const llm = fakeLlm(["pas du json", '```json\n{"n": "trois"}\n```', '{"n": 3}'], calls);
  const value = await llm.chatJson("specWriter", [{ role: "user", content: "x" }], z.object({ n: z.number() }));
  assert.deepEqual(value, { n: 3 });
  assert.equal(calls.length, 3);
  assert.match(JSON.stringify(calls[2]!.messages), /pas valide/);
});

test("budget comptabilisé et plafond respecté", async () => {
  const llm = fakeLlm(["ok"]);
  await llm.chat("interviewer", [{ role: "user", content: "x" }]);
  assert.equal(llm.budget.used, 15);
  const tight = new LlmClient(TEST_CONFIG, new Budget(10, 10), { env: { TEST_KEY: "k" }, fetch: async () => new Response("{}") });
  await assert.rejects(tight.chat("interviewer", []), BudgetExceededError);
});

test("clé absente : erreur explicite, aucune requête", async () => {
  let called = false;
  const llm = new LlmClient(TEST_CONFIG, new Budget(100), { env: {}, fetch: async () => { called = true; return new Response("{}"); } });
  await assert.rejects(llm.chat("interviewer", []), /TEST_KEY/);
  assert.equal(called, false);
});

test("lecture tolérante du JSON", () => {
  assert.deepEqual(parseJsonLoose('Voici : {"a": 1} merci'), { ok: true, value: { a: 1 } });
  assert.equal(parseJsonLoose("rien").ok, false);
});

test("onUsage reçoit tokens séparés, durée, modèle et fournisseur", async () => {
  const seen: Array<{ usage: any; meta: any }> = [];
  const llm = new LlmClient(TEST_CONFIG, new Budget(1_000_000), {
    env: { TEST_KEY: "k" },
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init.body)) as { model: string };
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 10, completion_tokens: 5 }, model: body.model }), { status: 200 });
    },
    onUsage: (_role, _tier, usage, meta) => seen.push({ usage, meta }),
  });
  await llm.chat("developer", [{ role: "user", content: "x" }]);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.usage.promptTokens, 10);
  assert.equal(seen[0]!.usage.completionTokens, 5);
  assert.ok(seen[0]!.usage.durationMs >= 0);
  assert.deepEqual(seen[0]!.meta, { model: "grand", provider: "test" });
});
