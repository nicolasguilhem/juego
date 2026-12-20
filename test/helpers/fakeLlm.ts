import { parseConfig } from "../../src/config.ts";
import { Budget, LlmClient } from "../../src/llm/client.ts";

export const TEST_CONFIG = parseConfig({
  version: 1,
  projectsDir: "/tmp/juego-tests-unused",
  llm: {
    providers: [{ id: "test", baseUrl: "https://llm.example.test/v1", apiKeyEnv: "TEST_KEY" }],
    tiers: {
      light: { provider: "test", model: "petit" },
      standard: { provider: "test", model: "moyen" },
      frontier: { provider: "test", model: "grand" },
    },
  },
  sandbox: {},
});

/** Client LLM dont les réponses JSON successives sont fournies par le test. */
export function fakeLlm(responses: unknown[], calls: Array<{ model: string; messages: unknown[] }> = []): LlmClient {
  let index = 0;
  return new LlmClient(TEST_CONFIG, new Budget(1_000_000), {
    env: { TEST_KEY: "k" },
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init.body)) as { model: string; messages: unknown[] };
      calls.push(body);
      const next = responses[Math.min(index++, responses.length - 1)];
      const content = typeof next === "string" ? next : JSON.stringify(next);
      return new Response(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5 }, model: body.model }), { status: 200 });
    },
  });
}
