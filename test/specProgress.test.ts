import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { makeTempDir } from "./helpers/tmp.ts";
import { Factory } from "../src/factory.ts";
import { NodeCommandRunner } from "../src/process/runner.ts";
import type { ProgressEvent } from "../src/progress/events.ts";
import { SPEC_SLOTS } from "../src/workshops/specWorkshop.ts";
import { WorkshopFiles } from "../src/workshops/common.ts";
import { TEST_CONFIG } from "./helpers/fakeLlm.ts";

const SPEC = new URL("../docs/exemples/specification-mastermind.md", import.meta.url).pathname;
const GOOD = readFileSync(SPEC, "utf8").replace(/## 10\. Décisions ouvertes[\s\S]*$/, "## 10. Décisions ouvertes\n\n- Aucune\n");
const ORACLE_OK = { examples: [{ id: "1", expectedInSpec: "4/0", recomputed: "4/0", matches: true }] };
const CARD = { title: "Code", goal: "deviner", howToPlay: ["essaie"], win: "trouvé", lose: "raté", levels: ["Facile", "Normal"], examples: [{ question: "q ?", answer: "r" }, { question: "s ?", answer: "t" }] };

async function setup(responses: unknown[], refused?: string) {
  let index = 0;
  const factory = new Factory({ ...TEST_CONFIG, projectsDir: makeTempDir("etapes-") }, new NodeCommandRunner(), {
    env: { TEST_KEY: "k" },
    fetch: async (_url, init) => {
      // Le Gardien relit la spécification en plusieurs appels : sa réponse ne fait pas partie du script.
      const isGuardian = String(init.body).includes("Tu es le Gardien");
      const decision = refused && String(init.body).includes(refused) ? "block" : "accept";
      const content = JSON.stringify(isGuardian ? { decision } : responses[Math.min(index++, responses.length - 1)]);
      return new Response(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200 });
    },
  });
  const project = await factory.createProject("Mon jeu");
  const slug = project.readMeta().slug;
  const files = new WorkshopFiles(project, "fiche-jeu");
  const sheet = files.readSheet(SPEC_SLOTS);
  for (const s of SPEC_SLOTS) sheet.slots[s.id] = { value: "ok", status: "confirmed" };
  files.writeSheet(sheet);
  const events: ProgressEvent[] = [];
  const seen: string[][] = [];
  factory.bus.onProgress((event) => {
    events.push(event);
    seen.push(factory.readSnapshot(slug).specProgress);
  });
  const steps = () => project.readJournal().filter((e) => e.kind === "specStep").map((e) => `${String(e.step)}:${String(e.attempt)}`);
  return { factory, project, slug, events, seen, steps };
}

test("sauvegarde de la fiche : chaque étape est journalisée et diffusée, reprise comprise", async () => {
  const { factory, slug, events, seen, steps } = await setup([
    // Première version refusée par le contrôle de forme : ses décisions restent ouvertes.
    { markdown: readFileSync(SPEC, "utf8") },
    { markdown: GOOD },
    ORACLE_OK,
    { compliant: true, issues: [] },
    CARD,
  ]);
  const result = await factory.specDraft(slug);
  assert.equal(result.ok, true);
  assert.deepEqual(steps(), ["write:1", "form:1", "write:2", "form:2", "examples:2", "rules:2", "guardian:2", "save:2", "card:1"]);
  const messages = events.flatMap((e) => (e.type === "specStep" ? [e.kidMessage] : []));
  assert.equal(messages[0], "J'écris la fiche de ton jeu");
  assert.ok(messages.includes("Je corrige ce qui n'allait pas (essai 2)"));
  assert.equal(messages.at(-1), "Je prépare la carte d'identité de ton jeu");
  assert.deepEqual(seen.at(-2), messages, "une page rechargée retrouve les étapes en cours");
  assert.deepEqual(events.at(-1), { type: "specDone", slug });
  assert.deepEqual(factory.readSnapshot(slug).specProgress, []);
});

test("sauvegarde de la fiche : une question à l'enfant est annoncée, un échec LLM efface les étapes", async () => {
  const asked = await setup([
    { markdown: GOOD },
    ORACLE_OK,
    { compliant: false, issues: [{ issue: "Égalité non définie.", question: "Qui gagne à égalité ?", answers: ["Personne", "On rejoue"], slots: ["win"] }] },
  ]);
  await asked.factory.specDraft(asked.slug);
  assert.deepEqual(asked.steps(), ["write:1", "form:1", "examples:1", "rules:1", "question:1"]);
  assert.deepEqual(asked.events.at(-1), { type: "specDone", slug: asked.slug }, "une question n'est pas un échec");

  const broken = await setup([{ pasDeMarkdown: true }]);
  await assert.rejects(broken.factory.specDraft(broken.slug));
  assert.deepEqual(broken.steps(), ["write:1"]);
  const done = broken.events.at(-1);
  assert.ok(done?.type === "specDone" && done.kidMessage, "l'échec est annoncé à une page qui suit la sauvegarde");
  assert.deepEqual(broken.factory.readSnapshot(broken.slug).specProgress, []);
});

test("sauvegarde de la fiche : aucune question annoncée si le Gardien les refuse toutes", async () => {
  const refused = await setup([
    { markdown: GOOD },
    ORACLE_OK,
    { compliant: false, issues: [{ issue: "Égalité non définie.", question: "Question refusée ?", answers: ["Oui", "Non"], slots: ["win"] }] },
    { markdown: GOOD },
    ORACLE_OK,
    { compliant: true, issues: [] },
    CARD,
  ], "Question refusée");
  assert.equal((await refused.factory.specDraft(refused.slug)).ok, true);
  assert.ok(refused.steps().includes("rules:1"));
  assert.ok(!refused.steps().some((s) => s.startsWith("question:")));
});
