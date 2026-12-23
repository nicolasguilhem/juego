import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { NodeCommandRunner } from "../src/process/runner.ts";
import { ProjectStore } from "../src/storage/projectStore.ts";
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
