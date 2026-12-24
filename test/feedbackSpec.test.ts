import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { NodeCommandRunner } from "../src/process/runner.ts";
import { ProjectStore } from "../src/storage/projectStore.ts";
import type { DesignWorkshop } from "../src/workshops/designWorkshop.ts";
import { FeedbackWorkshop } from "../src/workshops/feedbackWorkshop.ts";
import { fakeLlm } from "./helpers/fakeLlm.ts";
import { makeTempDir } from "./helpers/tmp.ts";

const ARCH = new URL("../docs/exemples/architecture-technique.md", import.meta.url);
const SPEC = new URL("../docs/exemples/specification-mastermind.md", import.meta.url);

test("retours : un exemple faux dans la spécification révisée est renvoyé au Rédacteur", async () => {
  const store = new ProjectStore(makeTempDir("retours-"), new NodeCommandRunner());
  const project = await store.create({ name: "Jeu", architecturePath: ARCH.pathname, specificationPath: SPEC.pathname, hostPlatform: "linux" });
  mkdirSync(project.feedbackDir, { recursive: true });
  const iteration = project.readMeta().state.iteration;
  writeFileSync(join(project.feedbackDir, `propositions-iteration-${iteration}.json`), JSON.stringify([{ id: "p1", kind: "rule", kidText: "k", change: "Nouvelle règle." }]));

  // L'exemple laisse des décisions ouvertes, que le linter refuse.
  const spec = readFileSync(SPEC, "utf8").replace(/(## [^\n]*Décisions ouvertes[^\n]*\n)[\s\S]*?(?=\n## |$)/, "$1\n- Aucune\n");
  const calls: Array<{ model: string; messages: unknown[] }> = [];
  const llm = fakeLlm(
    [
      { markdown: spec.replace("\n", "\n\nPremière version.\n") },
      { examples: [{ id: "4", expectedInSpec: "case 3", recomputed: "case 4", matches: false }] },
      { markdown: spec.replace("\n", "\n\nVersion corrigée.\n") },
      { examples: [{ id: "4", expectedInSpec: "case 4", recomputed: "case 4", matches: true }] },
    ],
    calls,
  );
  const unused = undefined as never;
  const result = await new FeedbackWorkshop({ project, llm, guardian: unused, design: unused }).applyChoices(["p1"]);

  assert.equal(result.ok, true);
  assert.equal(calls.length, 4);
  assert.match(JSON.stringify(calls[2]!.messages), /recalcul donne « case 4 »/);
  assert.match(readFileSync(project.specificationPath, "utf8"), /Version corrigée/);
});

async function withProposals(proposals: unknown[]) {
  const store = new ProjectStore(makeTempDir("retours-"), new NodeCommandRunner());
  const project = await store.create({ name: "Jeu", architecturePath: ARCH.pathname, specificationPath: SPEC.pathname, hostPlatform: "linux" });
  mkdirSync(project.feedbackDir, { recursive: true });
  writeFileSync(join(project.feedbackDir, `propositions-iteration-${project.readMeta().state.iteration}.json`), JSON.stringify(proposals));
  return project;
}

const RULE = { id: "p1", kind: "rule", kidText: "k", change: "Nouvelle règle." };
const validSpec = () => readFileSync(SPEC, "utf8").replace(/(## [^\n]*Décisions ouvertes[^\n]*\n)[\s\S]*?(?=\n## |$)/, "$1\n- Aucune\n");

test("retours : un désaccord persistant donne à l'enfant un message simple, sans toucher à la spécification", async () => {
  const project = await withProposals([RULE]);
  const before = readFileSync(project.specificationPath, "utf8");
  const wrong = { examples: [{ id: "4", expectedInSpec: "case 3", recomputed: "case 4", matches: false }] };
  const answer = { markdown: validSpec() };
  const llm = fakeLlm([answer, wrong, answer, wrong, answer, wrong]);
  const unused = undefined as never;
  const result = await new FeedbackWorkshop({ project, llm, guardian: unused, design: unused }).applyChoices(["p1"]);

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.doesNotMatch(result.kidMessage, /case 4|recalcul|spécification/);
  assert.match(result.issues[0]!, /recalcul/);
  assert.equal(readFileSync(project.specificationPath, "utf8"), before);
  assert.ok(project.readJournal().some((e) => e.kind === "feedbackRejected"));
});

test("retours : si la maquette échoue, ni la règle ni le style ne restent modifiés", async () => {
  const project = await withProposals([RULE, { id: "p2", kind: "visual", kidText: "k", change: "Rouge.", styleUpdate: { slot: "color", value: "coral" } }]);
  const before = readFileSync(project.specificationPath, "utf8");
  const sheet = { slots: { color: { value: "ocean", status: "confirmed" } } };
  const written: unknown[] = [];
  const drafted: Array<string | undefined> = [];
  const design = {
    files: { readSheet: () => structuredClone(sheet), writeSheet: (s: unknown) => written.push(s) },
    draft: async (specification?: string) => {
      drafted.push(specification);
      return { ok: false, issues: ["Gardien : refus"] };
    },
  } as unknown as DesignWorkshop;
  const llm = fakeLlm([{ markdown: validSpec() }, { examples: [] }]);
  const result = await new FeedbackWorkshop({ project, llm, guardian: undefined as never, design }).applyChoices(["p1", "p2"]);

  assert.equal(result.ok, false);
  assert.equal(readFileSync(project.specificationPath, "utf8"), before);
  assert.deepEqual(written.at(-1), sheet);
  assert.match(drafted[0]!, /Décisions ouvertes/, "la maquette est rédigée avec la nouvelle spécification");
});

test("retours : un défaut de forme apparu après les exemples reste corrigeable, avec le rappel des défauts précédents", async () => {
  const project = await withProposals([RULE]);
  const noQuit = validSpec().replace(/\bquit\b/g, "quitter");
  const wrong = { examples: [{ id: "4", expectedInSpec: "case 3", recomputed: "case 4", matches: false }] };
  const good = { markdown: validSpec() };
  const calls: Array<{ model: string; messages: unknown[] }> = [];
  const llm = fakeLlm([{ markdown: noQuit }, good, wrong, { markdown: noQuit }, good, { examples: [] }], calls);
  const result = await new FeedbackWorkshop({ project, llm, guardian: undefined as never, design: undefined as never }).applyChoices(["p1"]);

  assert.equal(result.ok, true);
  assert.match(JSON.stringify(calls[0]!.messages), /« quit »/);
  assert.match(JSON.stringify(calls[4]!.messages), /à ne pas réintroduire[^"]*recalcul/);
  assert.equal(project.readJournal().filter((e) => e.kind === "feedbackDraftRefused").length, 3);
});

test("retours : le refus d'une règle nomme l'idée qui bloque et garde la version refusée", async () => {
  const project = await withProposals([
    { ...RULE, kidText: "Touche la case." },
    { id: "p2", kind: "visual", kidText: "En rouge.", change: "Rouge." },
  ]);
  const noQuit = validSpec().replace(/\bquit\b/g, "quitter");
  const llm = fakeLlm([{ markdown: noQuit }]);
  const result = await new FeedbackWorkshop({ project, llm, guardian: undefined as never, design: undefined as never }).applyChoices(["p1", "p2"]);

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.kidMessage, /« Touche la case\. »\. Décoche-la/);
  assert.doesNotMatch(result.kidMessage, /En rouge/);
  const kept = join(project.feedbackDir, `specification-refusee-iteration-${project.readMeta().state.iteration}.md`);
  assert.equal(readFileSync(kept, "utf8"), noQuit);
});

test("retours : Gardien indisponible pendant la maquette, aucune idée n'est mise en cause", async () => {
  const project = await withProposals([{ id: "p1", kind: "visual", kidText: "En rouge.", change: "Rouge.", styleUpdate: { slot: "color", value: "coral" } }]);
  const design = {
    files: { readSheet: () => ({ slots: {} }), writeSheet: () => {} },
    draft: async () => ({ ok: false, issues: ["Gardien : unavailable"], unavailable: true }),
  } as unknown as DesignWorkshop;
  const result = await new FeedbackWorkshop({ project, llm: fakeLlm([]), guardian: undefined as never, design }).applyChoices(["p1"]);

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.kidMessage, /petite pause/);
  assert.doesNotMatch(result.kidMessage, /En rouge/);
  assert.ok(!project.readJournal().some((e) => e.kind === "feedbackRejected"));
});

test("retours : une idée refusée n'est plus montrée à l'Analyste, qui peut la reproposer", async () => {
  const project = await withProposals([RULE, { id: "p2", kind: "bug", kidText: "Plus tard", change: "-" }]);
  const wrong = { examples: [{ id: "4", expectedInSpec: "case 3", recomputed: "case 4", matches: false }] };
  const answer = { markdown: validSpec() };
  const calls: Array<{ model: string; messages: unknown[] }> = [];
  const llm = fakeLlm([answer, wrong, answer, wrong, answer, wrong, { proposals: [{ kind: "rule", kidText: "K !", change: "Autre règle." }] }], calls);
  const guardian = { check: async () => ({ decision: "accept" }) } as never;
  const workshop = new FeedbackWorkshop({ project, llm, guardian, design: undefined as never });

  await workshop.applyChoices(["p1"]);
  const { proposals } = await workshop.submit({ smiley: 3, wish: "Autrement" });

  const prompt = JSON.stringify(calls.at(-1)!.messages);
  assert.match(prompt, /<boite_a_idees>\\n- Plus tard\\n<\/boite_a_idees>/);
  assert.equal(proposals.length, 1);
  assert.deepEqual(workshop.readIdeas().map((p) => [p.id, p.change]), [["p2", "-"], ["p3", "Autre règle."]]);
});
