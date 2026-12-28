import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { makeTempDir } from "./helpers/tmp.ts";
import { OpencodeAgent } from "../src/agent/opencode.ts";
import { Factory } from "../src/factory.ts";
import { Guardian } from "../src/guardrails/guardian.ts";
import { Fabrication } from "../src/pipeline/fabrication.ts";
import { SPEC_SLOTS } from "../src/workshops/specWorkshop.ts";
import { type PlanStep, deltaPlan } from "../src/pipeline/plan.ts";
import type { ReviewContext, TestReviewer } from "../src/pipeline/testReviewer.ts";
import { SandboxVerifier } from "../src/pipeline/verifier.ts";
import { Git } from "../src/process/git.ts";
import { CommandError, type CommandRunner, NodeCommandRunner, type RunOptions, type RunResult } from "../src/process/runner.ts";
import { type ProgressEvent, ProgressBus } from "../src/progress/events.ts";
import { Sbx } from "../src/sandbox/sbx.ts";
import { ProjectStore } from "../src/storage/projectStore.ts";
import { ProjectInitializer } from "../src/template/initializer.ts";
import { FakeSandboxRunner, type Scenario, verifyOutput } from "./helpers/fakeSandbox.ts";
import { TEST_CONFIG, fakeLlm } from "./helpers/fakeLlm.ts";

const ARCH = new URL("../docs/exemples/architecture-technique.md", import.meta.url);
const SPEC = new URL("../docs/exemples/specification-mastermind.md", import.meta.url);

function write(dir: string, rel: string, content: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), content);
}

const STEP_TESTS: PlanStep = {
  id: "2a-tests-noyau", title: "t", kidLabel: "k", tier: "frontier", prompt: "écris les tests",
  criteria: { analyze: true, tests: "compile", requireTestsUnder: "test/core/" }, lockTestsUnder: "test/core/", reviewTestsAgainstSpec: true,
};
const STEP_CORE: PlanStep = {
  id: "2b-noyau", title: "t", kidLabel: "k", tier: "standard", prompt: "implémente",
  criteria: { analyze: true, tests: "pass", coreCoverage: 100 },
};
const FULL_LCOV = "SF:lib/core/feedback.dart\nDA:1,4\nDA:2,4\nend_of_record";

async function setup(scenario: Scenario, llmResponses: unknown[] = [{ decision: "accept" }], reviewer?: TestReviewer, wrap?: (inner: FakeSandboxRunner) => CommandRunner, onSleep?: () => Promise<void>) {
  const runner = new FakeSandboxRunner(scenario);
  const store = new ProjectStore(makeTempDir("juego-projets-"), runner);
  const project = await store.create({ name: "Mastermind de Léo", architecturePath: ARCH.pathname, specificationPath: SPEC.pathname, hostPlatform: "linux" });
  await new ProjectInitializer(runner, "flutter").initialize(project);
  const sbx = new Sbx(wrap ? wrap(runner) : runner, { command: "sbx", flutterKit: "./kit", agentWorkload: "opencode", verifyWorkload: "shell" });
  const bus = new ProgressBus();
  const events: ProgressEvent[] = [];
  bus.onProgress((e) => events.push(e));
  const config = { ...TEST_CONFIG, pipeline: { maxAttemptsPerStep: 3, escalateAfter: 1, maxInfraRetries: 2, infraRetryDelayMs: 1000, maxCoverageAttempts: 2 } };
  const reviews: string[] = [];
  const sleeps: number[] = [];
  const fabrication = new Fabrication(project, {
    config, sbx, bus,
    agent: new OpencodeAgent(sbx, config),
    verifier: new SandboxVerifier(sbx, project.sourceGit, 1000),
    guardian: new Guardian({ llm: fakeLlm(llmResponses) }),
    testReviewer: reviewer ?? { review: async (_spec, tests) => { reviews.push(...tests.map((t) => t.path)); return { compliant: true, issues: [], outOfScope: [] }; } },
    sleep: async (ms) => { sleeps.push(ms); await onSleep?.(); },
    uniqueId: (() => { let n = 0; return () => `id${++n}`; })(),
  });
  return { runner, project, fabrication, events, reviews, sleeps, config };
}

test("initialisation : gabarit appliqué, widget_test supprimé, fichiers et plateforme verrouillés", async () => {
  const { project } = await setup({ agent: () => [], verify: () => verifyOutput({}) });
  const meta = project.readMeta();
  assert.ok(meta.completedSteps.includes("1-initialisation"));
  assert.equal(existsSync(join(project.sourceDir, "test", "widget_test.dart")), false);
  assert.match(readFileSync(join(project.sourceDir, "pubspec.yaml"), "utf8"), /name: mastermind_de_leo/);
  assert.match(readFileSync(join(project.sourceDir, "lib/l10n/app_fr.arb"), "utf8"), /Mastermind de Léo/);
  assert.ok("test/architecture_test.dart" in meta.lockedFiles);
  assert.ok("lib/ui/theme/app_theme.dart" in meta.lockedFiles);
  assert.ok("linux" in meta.lockedDirs);
});

test("étape réussie : quarantaine, vérification, relecture, fusion et verrouillage des tests", async () => {
  const { project, fabrication, runner, reviews, events } = await setup({
    agent: ({ dir }) => {
      write(dir, "test/core/feedback_test.dart", "void main() {}\n");
      write(dir, "lib/core/feedback.dart", "int computeFeedback() => throw UnimplementedError();\n");
      return ['{"type":"tool_use","part":{"tool":"write","state":{"input":{"filePath":"lib/core/feedback.dart"}}}}', '{"type":"text","part":{"text":"Tests écrits."}}'];
    },
    verify: () => verifyOutput({ test: 1 }),
  });
  const outcome = await fabrication.runStep(STEP_TESTS);
  assert.equal(outcome.ok, true);
  const meta = project.readMeta();
  assert.ok(meta.completedSteps.includes("2a-tests-noyau"));
  assert.ok("test/core/feedback_test.dart" in meta.lockedFiles);
  assert.deepEqual(reviews, ["test/core/feedback_test.dart"]);
  assert.ok(existsSync(join(project.sourceDir, "lib/core/feedback.dart")), "fusion dans source/");
  assert.equal(runner.removed.length, 2, "sandbox agent et sandbox de vérification supprimées");
  assert.ok(events.some((e) => e.type === "agentActivity" && e.kidMessage === "J'écris les règles du jeu"));
  const remotes = await new Git(new NodeCommandRunner(), project.sourceDir).git(["remote"]);
  assert.deepEqual(remotes.split("\n").filter((r) => r.startsWith("sandbox-")), [], "aucun remote de sandbox ne reste");
});

test("un agent qui modifie un test verrouillé est refusé, puis réussit au second essai", async () => {
  let call = 0;
  const scenario: Scenario = {
    agent: ({ dir }) => {
      call++;
      if (call === 1) {
        write(dir, "test/core/feedback_test.dart", "void main() {}\n");
        write(dir, "lib/core/feedback.dart", "int f() => 0;\n");
      } else if (call === 2) {
        write(dir, "test/core/feedback_test.dart", "// j'ai simplifié le test\nvoid main() {}\n");
        write(dir, "lib/core/feedback.dart", "int f() => 1;\n");
      } else {
        write(dir, "lib/core/feedback.dart", "int f() => 2;\n");
      }
    },
    verify: () => verifyOutput({ lcov: FULL_LCOV }),
  };
  const { project, fabrication, events } = await setup(scenario);
  assert.equal((await fabrication.runStep(STEP_TESTS)).ok, true);
  const outcome = await fabrication.runStep(STEP_CORE);
  assert.equal(outcome.ok, true);
  if (outcome.ok) assert.equal(outcome.attempts, 2);
  const rejection = project.readJournal().find((e) => e.kind === "attemptRejected");
  assert.match(String(rejection?.feedback), /lockedFileModified/);
  assert.equal(rejection?.tier, "standard");
  const second = project.readJournal().filter((e) => e.kind === "agentRun").at(-1);
  assert.equal(second?.tier, "frontier", "escalade vers le frontier après un échec");
  const usage = project.readJournal().filter((e) => e.kind === "llmUsage" && e.role === "codingAgent").at(-1);
  assert.equal(usage?.tier, "frontier");
  assert.equal(typeof usage?.model, "string");
  assert.equal(typeof usage?.promptTokens, "number");
  assert.equal(typeof usage?.completionTokens, "number");
  assert.ok(events.some((e) => e.type === "checkResult" && !e.ok));
});

test("dépendance ajoutée, texte refusé par le Gardien, couverture insuffisante : trois refus puis adulte", async () => {
  let call = 0;
  const { project, fabrication, events } = await setup({
    agent: ({ dir }) => {
      call++;
      write(dir, "lib/core/feedback.dart", `int f() => ${call};\n`);
      if (call === 1) writeFileSync(join(dir, "pubspec.yaml"), `${readFileSync(join(dir, "pubspec.yaml"), "utf8")}  http: ^1.0.0\n`);
      if (call === 2) write(dir, "lib/l10n/app_fr.arb", JSON.stringify({ "@@locale": "fr", lose: "Tu es mort, du sang partout" }));
    },
    verify: () => verifyOutput({ lcov: "SF:lib/core/feedback.dart\nDA:1,1\nDA:2,0\nend_of_record" }),
  });
  const outcome = await fabrication.runPlan([STEP_CORE]);
  assert.equal(outcome.ok, false);
  const feedbacks = project.readJournal().filter((e) => e.kind === "attemptRejected").map((e) => String(e.feedback));
  assert.match(feedbacks[0]!, /lockedFileModified] pubspec/);
  assert.match(feedbacks[1]!, /Gardien/);
  assert.match(feedbacks[2]!, /Couverture/);
  const incomplete = project.readJournal().filter((e) => e.kind === "coverageIncomplete");
  assert.equal(incomplete.length, 2, "deux compléments avant de compter l'échec");
  assert.equal(call, 5);
  assert.ok(events.some((e) => e.type === "needsAdult"));
  assert.equal(project.readMeta().completedSteps.includes("2b-noyau"), false);
});

const PARTIAL_LCOV = "SF:lib/core/feedback.dart\nDA:1,1\nDA:2,0\nend_of_record";

test("couverture incomplète : l'essai suivant ajoute les tests sans refaire le travail", async () => {
  let call = 0;
  const prompts: string[] = [];
  const kept: string[] = [];
  const { project, fabrication, events } = await setup({
    agent: ({ dir, prompt }) => {
      prompts.push(prompt);
      if (++call === 1) return void write(dir, "lib/core/feedback.dart", "int f() => 1;\n");
      kept.push(readFileSync(join(dir, "lib/core/feedback.dart"), "utf8"));
      write(dir, `test/core/complement_${call}_test.dart`, "void main() {}\n");
    },
    // Le premier complément casse un test : il n'est pas gardé.
    verify: () => verifyOutput({ lcov: call < 3 ? PARTIAL_LCOV : FULL_LCOV, test: call === 2 ? 1 : 0 }),
  });
  const outcome = await fabrication.runStep(STEP_CORE);
  assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.report);
  assert.deepEqual(kept, ["int f() => 1;\n", "int f() => 1;\n"]);
  assert.match(prompts[1]!, /DÉJÀ dans le dépôt[\s\S]*lignes 2/);
  assert.match(prompts[2]!, /lignes 2[\s\S]*Des tests échouent/);
  assert.equal(existsSync(join(project.sourceDir, "test/core/complement_2_test.dart")), false);
  assert.ok(existsSync(join(project.sourceDir, "test/core/complement_3_test.dart")));
  const rejected = project.readJournal().filter((e) => e.kind === "attemptRejected");
  assert.equal(rejected.length, 1, "le complément refusé est journalisé comme un refus");
  assert.match(String(rejected[0]!.feedback), /Des tests échouent/);
  assert.deepEqual(project.readJournal().filter((e) => e.kind === "agentRun").map((e) => e.tier), ["standard", "standard", "standard"]);
  assert.ok(events.some((e) => e.type === "checkResult" && e.kidMessage === "Il manque quelques vérifications, je les ajoute"));
  const git = new Git(new NodeCommandRunner(), project.sourceDir);
  assert.equal((await git.git(["branch", "--list", "couverture/*"])).trim(), "");
});

test("couverture jamais complétée : un échec tous les trois essais, puis adulte", async () => {
  let call = 0;
  const kept: boolean[] = [];
  const { project, fabrication } = await setup({
    agent: ({ dir }) => {
      kept.push(existsSync(join(dir, "lib/core/feedback.dart")));
      write(dir, "lib/core/feedback.dart", `int f() => ${++call};\n`);
    },
    verify: () => verifyOutput({ lcov: PARTIAL_LCOV }),
  });
  const outcome = await fabrication.runStep(STEP_CORE);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.attempts, 9);
  assert.deepEqual(kept, [false, true, true, false, true, true, false, true, true]);
  assert.equal(project.readJournal().filter((e) => e.kind === "attemptRejected").length, 3);
});

test("couverture insuffisante avec un autre échec : refus normal, rien n'est gardé", async () => {
  const kept: boolean[] = [];
  let call = 0;
  const { project, fabrication } = await setup({
    agent: ({ dir }) => {
      kept.push(existsSync(join(dir, "lib/core/feedback.dart")));
      write(dir, "lib/core/feedback.dart", `int f() => ${++call};\n`);
    },
    verify: () => verifyOutput({ lcov: PARTIAL_LCOV, analyze: 1 }),
  });
  assert.equal((await fabrication.runStep(STEP_CORE)).ok, false);
  assert.deepEqual(kept, [false, false, false]);
  assert.equal(project.readJournal().some((e) => e.kind === "coverageIncomplete"), false);
});

/** Ajout d'une dépendance : refusé par les contrôles statiques. */
const addDependency = (dir: string) => writeFileSync(join(dir, "pubspec.yaml"), `${readFileSync(join(dir, "pubspec.yaml"), "utf8")}  http: ^1.0.0\n`);
const tiers = (journal: Array<Record<string, unknown>>) => journal.filter((e) => e.kind === "agentRun").map((e) => e.tier);

test("le complément annoncé au dernier essai s'exécute, même au plafond absolu", async () => {
  let call = 0;
  const { fabrication, config } = await setup({
    agent: ({ dir }) => {
      write(dir, "lib/core/feedback.dart", `int f() => ${++call};\n`);
      if (call < 8) addDependency(dir);
    },
    verify: () => verifyOutput({ lcov: call === 8 ? PARTIAL_LCOV : FULL_LCOV }),
  });
  config.pipeline.maxAttemptsPerStep = 8;
  const outcome = await fabrication.runStep(STEP_CORE);
  assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.report);
  assert.equal(outcome.attempts, 9);
});

test("un complément garde le niveau de modèle de l'essai qui a produit le travail", async () => {
  let call = 0;
  const { project, fabrication } = await setup({
    agent: ({ dir }) => {
      write(dir, "lib/core/feedback.dart", `int f() => ${++call};\n`);
      if (call === 1) addDependency(dir);
    },
    verify: () => verifyOutput({ lcov: call === 2 ? PARTIAL_LCOV : FULL_LCOV }),
  });
  assert.equal((await fabrication.runStep(STEP_CORE)).ok, true);
  assert.deepEqual(tiers(project.readJournal()), ["standard", "frontier", "frontier"]);
});

test("les compléments ne comptent pas pour le passage au frontier", async () => {
  let call = 0;
  const { project, fabrication, config } = await setup({
    agent: ({ dir }) => write(dir, "lib/core/feedback.dart", `int f() => ${++call};\n`),
    verify: () => verifyOutput({ lcov: call < 4 ? PARTIAL_LCOV : FULL_LCOV }),
  });
  config.pipeline.escalateAfter = 3;
  assert.equal((await fabrication.runStep(STEP_CORE)).ok, true);
  assert.deepEqual(tiers(project.readJournal()), ["standard", "standard", "standard", "standard"]);
});

test("travail gardé impossible à replacer : l'agent reçoit les lignes et refait l'étape", async () => {
  let call = 0;
  const prompts: string[] = [];
  const { project, fabrication } = await setup(
    {
      agent: ({ dir, prompt }) => {
        prompts.push(prompt);
        write(dir, "lib/core/feedback.dart", `int f() => ${++call};\n`);
      },
      // Essai 2 : complément refusé (test rouge). Essai 3 : la reprise échoue.
      verify: () => verifyOutput({ lcov: call < 3 ? PARTIAL_LCOV : FULL_LCOV, test: call === 2 ? 1 : 0 }),
    },
    undefined,
    undefined,
    (inner) => {
      let restores = 0;
      return {
        run: async (command: string, args: string[], options?: RunOptions): Promise<RunResult> => {
          const result = await inner.run(command, args, options);
          return args.some((a) => a.includes("# juego-draft")) && ++restores === 2 ? { ...result, exitCode: 1 } : result;
        },
      };
    },
  );
  assert.equal((await fabrication.runStep(STEP_CORE)).ok, true);
  assert.match(prompts[2]!, /n'a pas pu être replacé[\s\S]*lignes 2[\s\S]*Des tests échouent/);
  assert.doesNotMatch(prompts[2]!, /DÉJÀ dans le dépôt/);
  assert.ok(project.readJournal().some((e) => e.kind === "draftNotRestored"));
});

test("compléments épuisés : l'agent est prévenu que le travail est abandonné", async () => {
  let call = 0;
  const prompts: string[] = [];
  const { fabrication } = await setup({
    agent: ({ dir, prompt }) => {
      prompts.push(prompt);
      write(dir, "lib/core/feedback.dart", `int f() => ${++call};\n`);
    },
    verify: () => verifyOutput({ lcov: call < 4 ? PARTIAL_LCOV : FULL_LCOV, test: call === 3 ? 1 : 0 }),
  });
  assert.equal((await fabrication.runStep(STEP_CORE)).ok, true);
  assert.match(prompts[3]!, /abandonné[\s\S]*Des tests échouent/);
});

test("aucun hook git ne s'exécute sur l'hôte", async () => {
  const dir = makeTempDir("hooks-");
  const git = new Git(new NodeCommandRunner(), dir);
  await git.init();
  const marker = join(dir, "hook-execute");
  write(dir, ".git/hooks/pre-commit", `#!/bin/sh\ntouch ${marker}\n`);
  await new NodeCommandRunner().run("chmod", ["+x", join(dir, ".git/hooks/pre-commit")]);
  write(dir, "a.txt", "a");
  await git.commitAll("test");
  assert.equal(existsSync(marker), false);
});

test("étape 2a : un test désactivé est refusé ; la relecture reçoit l'API de lib/core puis les points précédents", async () => {
  let call = 0;
  const contexts: ReviewContext[] = [];
  const reviewer: TestReviewer = {
    review: async (_spec, _tests, context) => {
      contexts.push(context ?? {});
      return contexts.length === 1
        ? { compliant: false, issues: ["cas 3 absent"], outOfScope: [] }
        : { compliant: true, issues: [], outOfScope: [] };
    },
  };
  const { fabrication, project } = await setup(
    {
      agent: ({ dir }) => {
        call++;
        write(dir, "lib/core/feedback.dart", `int f() => throw UnimplementedError(); // essai ${call}\n`);
        write(dir, "test/core/feedback_test.dart", call === 1 ? "void main() { test('x', () {}, skip: true); }\n" : `void main() {} // essai ${call}\n`);
      },
      verify: () => verifyOutput({ test: 1 }),
    },
    undefined,
    reviewer,
  );
  const outcome = await fabrication.runStep(STEP_TESTS);
  assert.equal(outcome.ok, true);
  assert.equal(call, 3, "essai 1 refusé (skip), essai 2 refusé par le relecteur, essai 3 accepté");
  assert.equal(contexts.length, 2, "le relecteur n'est pas appelé quand un test est désactivé");
  assert.deepEqual(contexts[0]!.previousIssues, []);
  assert.deepEqual(contexts[1]!.previousIssues, ["[P1] cas 3 absent"]);
  assert.ok(contexts[0]!.coreApi?.some((f) => f.path === "lib/core/feedback.dart"));
  assert.ok(project.readMeta().completedSteps.includes("2a-tests-noyau"));
});

test("un rejet statique après une relecture refusée n'efface pas les points de relecture dans le prompt suivant", async () => {
  let call = 0;
  const prompts: string[] = [];
  let reviews = 0;
  const reviewer: TestReviewer = {
    review: async () => (++reviews === 1 ? { compliant: false, issues: ["cas 3 absent"], outOfScope: [] } : { compliant: true, issues: [], outOfScope: [] }),
  };
  const { fabrication } = await setup(
    {
      agent: ({ dir, prompt }) => {
        call++;
        prompts.push(prompt);
        write(dir, "lib/core/feedback.dart", `int f() => throw UnimplementedError(); // essai ${call}\n`);
        write(dir, "test/core/feedback_test.dart", call === 2 ? "void main() { test('x', () {}, skip: true); }\n" : `void main() {} // essai ${call}\n`);
      },
      verify: () => verifyOutput({ test: 1 }),
    },
    undefined,
    reviewer,
  );
  const outcome = await fabrication.runStep(STEP_TESTS);
  assert.equal(outcome.ok, true);
  assert.match(prompts[1]!, /cas 3 absent/);
  assert.match(prompts[2]!, /skip|désactivé/i, "le rejet statique reste signalé");
  assert.match(prompts[2]!, /cas 3 absent/, "le point de relecture est conservé");
});

test("les artefacts réécrits par pub get sont restaurés avant le commit : pas de rejet pour fichier verrouillé", async () => {
  const { fabrication, project } = await setup({
    agent: ({ dir }) => {
      write(dir, "lib/core/feedback.dart", "int f() => 1;\n");
      write(dir, "test/core/feedback_test.dart", "void main() {}\n");
      write(dir, "analysis_options.yaml", "# réécrit par pub get\n");
      write(dir, "pubspec.lock", "# réécrit\n");
      write(dir, "linux/flutter/generated_plugins.cmake", "# réécrit\n");
    },
    verify: () => verifyOutput({ test: 1 }),
  });
  const outcome = await fabrication.runStep(STEP_TESTS);
  assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.report);
  assert.doesNotMatch(readFileSync(join(project.sourceDir, "analysis_options.yaml"), "utf8"), /réécrit/);
  assert.equal(existsSync(join(project.sourceDir, "linux/flutter/generated_plugins.cmake")), false);
});

test("échec final : le rapport pour l'adulte liste les points de relecture non résolus", async () => {
  const reviewer: TestReviewer = { review: async () => ({ compliant: false, issues: ["cas 3 absent"], outOfScope: [] }) };
  let call = 0;
  const { fabrication } = await setup(
    {
      agent: ({ dir }) => {
        call++;
        write(dir, "lib/core/feedback.dart", `int f() => 1; // ${call}\n`);
        write(dir, "test/core/feedback_test.dart", `void main() {} // ${call}\n`);
      },
      verify: () => verifyOutput({ test: 1 }),
    },
    undefined,
    reviewer,
  );
  const outcome = await fabrication.runStep(STEP_TESTS);
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.match(outcome.report, /non résolus à la fin :\n- .*cas 3 absent/);
});

test("consignes de l'agent : tests rouges tolérés seulement si l'étape l'annonce, skip interdit à l'étape 2a", async () => {
  const { buildAgentsMd, initialPlan } = await import("../src/pipeline/plan.ts");
  const md = buildAgentsMd({ gameName: "Jeu", dartPackage: "jeu", lockedPaths: [] });
  assert.match(md, /SAUF si l'énoncé de l'étape dit que des tests rouges sont attendus/);
  assert.doesNotMatch(md, /Corrige jusqu'à ce que ce soit vert/);
  const step2a = initialPlan().find((s) => s.id === "2a-tests-noyau")!;
  assert.match(step2a.prompt, /ÉCHOUENT forcément/);
  assert.match(step2a.prompt, /skip/);
});

test("étape relue : l'essai suivant repart du brouillon, et corriger un point ne consomme pas d'essai", async () => {
  let reviews = 0;
  const contexts: ReviewContext[] = [];
  // Un point corrigé et un nouveau point à chaque relecture : quatre essais malgré un budget de trois.
  const reviewer: TestReviewer = {
    review: async (_spec, _tests, context) => {
      contexts.push(context ?? {});
      reviews++;
      return reviews < 4 ? { compliant: false, issues: [`cas ${reviews} absent`], outOfScope: [], fixed: [reviews - 1] } : { compliant: true, issues: [], outOfScope: [] };
    },
  };
  let call = 0;
  const kept: boolean[] = [];
  const prompts: string[] = [];
  const { fabrication, project } = await setup(
    {
      agent: ({ dir, prompt }) => {
        call++;
        prompts.push(prompt);
        kept.push(existsSync(join(dir, "test/core/essai_1_test.dart")));
        write(dir, "lib/core/feedback.dart", `int f() => ${call};\n`);
        write(dir, `test/core/essai_${call}_test.dart`, "void main() {}\n");
      },
      verify: () => verifyOutput({ test: 1 }),
    },
    undefined,
    reviewer,
  );
  const outcome = await fabrication.runStep(STEP_TESTS);
  assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.report);
  assert.equal(call, 4);
  assert.deepEqual(kept, [false, true, true, true]);
  assert.match(prompts[1]!, /ne le réécris pas/);
  assert.deepEqual(contexts[2]!.previousIssues, ["[P2] cas 2 absent"]);
  assert.deepEqual(contexts[2]!.fixedIssues, ["[P1] cas 1 absent"]);
  const git = new Git(new NodeCommandRunner(), project.sourceDir);
  assert.equal((await git.git(["branch", "--list", "brouillon/*"])).trim(), "", "brouillon supprimé après validation");
  assert.equal(existsSync(join(project.root, "brouillons", "points-2a-tests-noyau.json")), false);
});

async function ambiguousRule(failures: { card?: boolean; guardian?: boolean } = {}) {
  const projectsDir = makeTempDir("juego-question-");
  const runner = new FakeSandboxRunner({
    agent: ({ dir }) => {
      write(dir, "lib/core/feedback.dart", "int f() => 0;\n");
      write(dir, "test/core/feedback_test.dart", "void main() {}\n");
    },
    verify: () => verifyOutput({ test: 1 }),
  });
  const good = readFileSync(SPEC, "utf8").replace(/## 10\. Décisions ouvertes[\s\S]*$/, "## 10. Décisions ouvertes\n\n- Aucune\n");
  const reply = (body: unknown) => {
    const system = (JSON.parse(String(body)) as { messages: Array<{ content: string }> }).messages[0]!.content;
    if (/LISTE DE CONTRÔLE FIXE/.test(system))
      return { compliant: false, issues: [{ issue: "Égalité non définie", situation: "Vous finissez à égalité.", unclear: "On ne sait pas qui gagne.", ask: "Que doit-il se passer ?", answers: ["Personne", "On rejoue"], slots: ["win"] }] };
    if (/Rédacteur de spécifications/.test(system)) return { markdown: good };
    if (/recalcules/.test(system)) return { examples: [] };
    if (/Contrôleur de conformité/.test(system)) return { compliant: true, issues: [] };
    if (failures.card && /pour un enfant de 10 ans/.test(system)) return "illisible";
    if (failures.guardian && /Gardien de juego/.test(system) && String(body).includes("Que doit-il se passer")) return "illisible";
    if (/pour un enfant de 10 ans/.test(system)) return { title: "t", goal: "g", howToPlay: ["h"], win: "w", lose: "l", levels: ["a", "b"], examples: [{ question: "q", answer: "r" }] };
    if (/Interviewer/.test(system)) return { reply: "Merci !", quickReplies: [], slotUpdates: [], answeredClarification: true };
    return { decision: "accept" };
  };
  const factory = new Factory({ ...TEST_CONFIG, projectsDir }, runner, {
    env: { TEST_KEY: "k" },
    fetch: async (_url, init) => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply(init.body)) } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200 }),
  });
  const project = await factory.store.create({ name: "Jeu", architecturePath: ARCH.pathname, specificationPath: SPEC.pathname, hostPlatform: "linux" });
  const slug = project.readMeta().slug;
  project.setState({ ...project.readMeta().state, phase: "implementing", iteration: 1 });
  writeFileSync(join(project.inputsDir, "fiche-jeu.json"), JSON.stringify({ slots: Object.fromEntries(SPEC_SLOTS.map((s) => [s.id, { value: "ok", status: "confirmed" }])) }));

  return { factory, project, slug };
}

test("règle ambiguë : question à l'enfant, spécification corrigée, puis reprise de la fabrication", async () => {
  const { factory, project, slug } = await ambiguousRule();
  assert.equal((await factory.fabricate(slug)).status, "clarification");
  assert.equal(project.readMeta().state.phase, "buildClarification");
  assert.match(factory.readSnapshot(slug).specChat.at(-1)!.text, /Que doit-il se passer/);

  await factory.specMessage(slug, "On rejoue");
  const drafted = await factory.specDraft(slug);
  assert.equal(drafted.ok, true);
  assert.equal(project.readMeta().state.phase, "implementing");
  const points = JSON.parse(readFileSync(join(project.root, "brouillons", "points-2a-tests-noyau.json"), "utf8")) as Array<{ answer?: string; status: string; text: string }>;
  assert.equal(points[0]!.answer, "On rejoue");
  assert.equal(points[0]!.status, "open");
  assert.match(points[0]!.text, /La spécification a été précisée/);
});

test("règle ambiguë : une carte d'identité en échec ne retient pas la fabrication", async () => {
  const { factory, project, slug } = await ambiguousRule({ card: true });
  await factory.fabricate(slug);
  await factory.specMessage(slug, "On rejoue");
  assert.equal((await factory.specDraft(slug)).ok, true);
  assert.equal(project.readMeta().state.phase, "implementing");
});

test("règle ambiguë : Gardien indisponible sur la question, la fabrication se met en pause", async () => {
  const { factory, project, slug } = await ambiguousRule({ guardian: true });
  assert.equal((await factory.fabricate(slug)).status, "paused");
  assert.equal(project.readMeta().state.phase, "implementing");
});

/** Fait échouer les `sbx create` demandés, comme le fait sbx quand la sandbox ne démarre pas. */
class FlakyCreateRunner implements CommandRunner {
  creates = 0;
  constructor(
    private readonly inner: FakeSandboxRunner,
    private readonly failures: number,
  ) {}
  async run(command: string, args: string[], options?: RunOptions): Promise<RunResult> {
    if (command === "sbx" && args[0] === "create" && this.creates++ < this.failures) {
      const stderr = `${"avertissement ".repeat(100)}\nerror: failed to run sandbox container`;
      return { exitCode: 1, stdout: "", stderr, stdoutBuffer: Buffer.alloc(0), timedOut: false };
    }
    return this.inner.run(command, args, options);
  }
}

const AGENT_OK: Scenario = {
  agent: ({ dir }) => {
    write(dir, "test/core/feedback_test.dart", "void main() {}\n");
    write(dir, "lib/core/feedback.dart", "int f() => 0;\n");
  },
  verify: () => verifyOutput({ test: 1 }),
};

test("erreur d'infrastructure : nouvelle tentative automatique, journalisée, sans consommer d'essai", async () => {
  let flaky!: FlakyCreateRunner;
  const { fabrication, project, sleeps, events } = await setup(AGENT_OK, undefined, undefined, (r) => (flaky = new FlakyCreateRunner(r, 2)));
  const outcome = await fabrication.runStep(STEP_TESTS);
  assert.equal(outcome.ok, true);
  if (outcome.ok) assert.equal(outcome.attempts, 1, "les pannes ne comptent pas comme des essais");
  assert.deepEqual(sleeps, [1000, 2000], "délai doublé à chaque nouvelle tentative");
  const errors = project.readJournal().filter((e) => e.kind === "infraError");
  assert.equal(errors.length, 2);
  assert.match(String(errors[0]?.message), /failed to run sandbox container/, "la fin de stderr est conservée");
  assert.ok(events.some((e) => e.type === "agentActivity" && /réessaie/.test(e.kidMessage)));
});

test("erreur d'infrastructure persistante : limite atteinte, rapport complet pour l'adulte", async () => {
  const { fabrication, project } = await setup(AGENT_OK, undefined, undefined, (r) => new FlakyCreateRunner(r, 99));
  const outcome = await fabrication.runPlan([STEP_TESTS]);
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.match(outcome.report, /failed to run sandbox container/);
  assert.equal(project.readJournal().filter((e) => e.kind === "infraError").length, 3, "1 échec + 2 nouvelles tentatives");
  assert.ok(project.readJournal().some((e) => e.kind === "stepFailed"));
});

// Windows n'a pas de bit d'exécution : chmod n'y produit aucune différence.
test("droits changés sur le dépôt du jeu : la fabrication continue", { skip: process.platform === "win32" }, async () => {
  const { project, fabrication } = await setup(AGENT_OK);
  await project.sourceGit.git(["config", "core.filemode", "true"]);
  chmodSync(join(project.sourceDir, "pubspec.yaml"), 0o755);
  assert.notEqual(await project.sourceGit.localChanges(), "");
  const outcome = await fabrication.runStep(STEP_TESTS);
  assert.equal(outcome.ok, true);
});

test("dépôt du jeu modifié : arrêt avant de lancer l'agent", async () => {
  const { project, fabrication, runner } = await setup({ agent: () => assert.fail("agent lancé"), verify: () => verifyOutput({}) });
  write(project.sourceDir, "lib/l10n/app_fr.arb", "{}\n");
  const outcome = await fabrication.runStep(STEP_TESTS);
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.match(outcome.report, /modifié en dehors de juego[\s\S]*git restore[\s\S]*app_fr\.arb/);
  assert.equal(runner.commands.filter((c) => c[0] === "sbx").length, 0);
});

test("fichier non suivi dans le dépôt du jeu : arrêt avant de lancer l'agent", async () => {
  const { project, fabrication, runner } = await setup({ agent: () => assert.fail("agent lancé"), verify: () => verifyOutput({}) });
  write(project.sourceDir, "test/core/feedback_test.dart", "// local\n");
  const outcome = await fabrication.runStep(STEP_TESTS);
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.match(outcome.report, /à déplacer[\s\S]*test\/core\/feedback_test\.dart/);
  assert.equal(runner.commands.filter((c) => c[0] === "sbx").length, 0);
});

test("erreur git pendant le contrôle du dépôt : nouvelles tentatives puis rapport pour l'adulte", async () => {
  const { project, fabrication, sleeps } = await setup({ agent: () => assert.fail("agent lancé"), verify: () => verifyOutput({}) });
  write(project.sourceDir, ".git/config.lock", "");
  const outcome = await fabrication.runPlan([STEP_TESTS]);
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.match(outcome.report, /config/);
  assert.deepEqual(sleeps, [1000, 2000]);
  assert.ok(project.readJournal().some((e) => e.kind === "stepFailed"));
});

test("verrou git momentané pendant la fusion : la fusion seule est rejouée", async () => {
  let runs = 0;
  let lock = "";
  const { project, fabrication, sleeps } = await setup(
    {
      agent: (context) => {
        runs++;
        lock = join(project.sourceDir, ".git", "index.lock");
        writeFileSync(lock, "");
        return AGENT_OK.agent(context);
      },
      verify: AGENT_OK.verify,
    },
    undefined,
    undefined,
    undefined,
    async () => rmSync(lock),
  );
  const outcome = await fabrication.runStep(STEP_TESTS);
  assert.equal(outcome.ok, true);
  assert.equal(runs, 1);
  assert.deepEqual(sleeps, [1000]);
});

test("fusion refusée : arrêt immédiat, sans relancer l'agent, cause en tête du rapport", async () => {
  let runs = 0;
  const { project, fabrication, sleeps } = await setup({
    agent: (context) => {
      runs++;
      // Un fichier non suivi sur l'hôte, que la fusion écraserait.
      write(project.sourceDir, "test/core/feedback_test.dart", "// local\n");
      return AGENT_OK.agent(context);
    },
    verify: AGENT_OK.verify,
  });
  const outcome = await fabrication.runStep(STEP_TESTS);
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.match(outcome.report, /^L'étape « 2a-tests-noyau » a passé les contrôles mais sa fusion/);
  assert.equal(runs, 1);
  assert.deepEqual(sleeps, []);
});

test("CommandError garde la fin de stderr, où se trouve la vraie cause", () => {
  const stderr = `${"x".repeat(3000)}\nerror: la vraie cause`;
  const error = new CommandError("sbx create", { exitCode: 1, stdout: "", stderr, stdoutBuffer: Buffer.alloc(0), timedOut: false });
  assert.match(error.message, /la vraie cause$/);
});

test("projets sous le dossier de root : fabrication refusée avant toute sandbox, message pour l'adulte", async () => {
  const projectsDir = makeTempDir("juego-root-");
  const runner = new FakeSandboxRunner({ agent: () => [], verify: () => verifyOutput({}) });
  const project = await new ProjectStore(projectsDir, runner).create({ name: "Jeu", architecturePath: ARCH.pathname, specificationPath: SPEC.pathname, hostPlatform: "linux" });
  project.setState({ ...project.readMeta().state, phase: "implementing" });
  const factory = new Factory({ ...TEST_CONFIG, projectsDir }, runner, { env: { TEST_KEY: "k" }, rootHome: projectsDir });
  const events: ProgressEvent[] = [];
  factory.bus.onProgress((e) => events.push(e));

  const result = await factory.fabricate(project.readMeta().slug);

  assert.equal(result.status, "needsAdult");
  const { state, completedSteps } = project.readMeta();
  assert.equal(state.phase, "needsAdult");
  assert.match(state.lastReason ?? "", /déplacer ce dossier hors de/);
  assert.deepEqual(completedSteps, []);
  assert.deepEqual(events.map((e) => e.type), ["needsAdult"]);
  assert.equal(project.readJournal().some((e) => e.kind === "process" && e.command === "sbx"), false);

  factory.resumeAfterAdult(project.readMeta().slug);
  assert.equal(project.readMeta().state.phase, "implementing");
});

test("brouillon : un essai refusé par les contrôles ne remplace pas le dernier travail accepté", async () => {
  let call = 0;
  const prompts: string[] = [];
  const contents: string[] = [];
  const { fabrication } = await setup(
    {
      agent: ({ dir, prompt }) => {
        call++;
        prompts.push(prompt);
        if (call > 1) contents.push(readFileSync(join(dir, "lib/core/feedback.dart"), "utf8"));
        write(dir, "lib/core/feedback.dart", `int f() => ${call};\n`);
        write(dir, "test/core/feedback_test.dart", `void main() {} // ${call}\n`);
      },
      // La vérification du deuxième essai échoue : son code ne doit pas être gardé.
      verify: () => verifyOutput({ test: 1, ...(call === 2 ? { analyze: 1 } : {}) }),
    },
    undefined,
    { review: async () => (call < 3 ? { compliant: false, issues: ["cas 1 absent"], outOfScope: [] } : { compliant: true, issues: [], outOfScope: [] }) },
  );
  const outcome = await fabrication.runStep(STEP_TESTS);
  assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.report);
  assert.deepEqual(contents, ["int f() => 1;\n", "int f() => 1;\n"]);
  assert.match(prompts[2]!, /n'y est pas/);
});

/** Une première version dont le test du noyau est verrouillé, puis les étapes d'amélioration jouées par `improve`. */
async function improvement(improve: (dir: string) => void, reviewer?: TestReviewer) {
  let call = 0;
  const context = await setup(
    {
      agent: ({ dir }) => {
        if (call++ === 0) write(dir, "test/core/old_test.dart", "// piste de 50 cases\nvoid main() {}\n");
        else improve(dir);
      },
      verify: () => verifyOutput({ test: 1 }),
    },
    [{ decision: "accept" }],
    reviewer,
  );
  assert.equal((await context.fabrication.runStep(STEP_TESTS)).ok, true);
  return context;
}

test("amélioration qui change une règle : le test périmé est mis à jour, relu puis reverrouillé", async () => {
  const { project, fabrication, reviews } = await improvement((dir) => write(dir, "test/core/old_test.dart", "// piste de 40 cases\nvoid main() {}\n"));
  const before = project.readMeta().lockedFiles["test/core/old_test.dart"];
  const outcome = await fabrication.runStep(deltaPlan(["[rule] Piste de 40 cases."], 2)[0]!);
  assert.equal(outcome.ok, true);
  const after = project.readMeta().lockedFiles["test/core/old_test.dart"];
  assert.ok(after);
  assert.notEqual(after, before);
  assert.equal(reviews.filter((p) => p === "test/core/old_test.dart").length, 2);
});

test("amélioration qui change une règle : un test périmé supprimé est relu et son verrou disparaît", async () => {
  const { project, fabrication, reviews } = await improvement((dir) => {
    rmSync(join(dir, "test/core/old_test.dart"));
    write(dir, "test/core/new_test.dart", "void main() {}\n");
  });
  assert.equal((await fabrication.runStep(deltaPlan(["[rule] Piste de 40 cases."], 2)[0]!)).ok, true);
  assert.deepEqual(Object.keys(project.readMeta().lockedFiles).filter((f) => f.startsWith("test/core/")), ["test/core/new_test.dart"]);
  assert.ok(reviews.includes("test/core/new_test.dart"));
});

test("amélioration sans changement de règle : les tests restent verrouillés", async () => {
  const { project, fabrication } = await improvement((dir) => write(dir, "test/core/old_test.dart", "// modifié\nvoid main() {}\n"));
  assert.equal((await fabrication.runStep(deltaPlan(["[visual] Boutons plus grands."], 2)[0]!)).ok, false);
  assert.match(String(project.readJournal().find((e) => e.kind === "attemptRejected")?.feedback), /lockedFileModified/);
});

test("test verrouillé contraire à la spécification : arrêt immédiat avec un message clair", async () => {
  let reviews = 0;
  const locked: string[][] = [];
  const { project, fabrication } = await improvement((dir) => write(dir, "test/core/new_test.dart", "void main() {}\n"), {
    review: async (_spec, _tests, context) => {
      locked.push(context?.lockedTests ?? []);
      if (reviews++ === 0) return { compliant: true, issues: [], outOfScope: [] };
      return { compliant: false, issues: ["old_test.dart attend 50 cases"], outOfScope: [], lockedContradictions: ["test/core/old_test.dart"] };
    },
  });
  const outcome = await fabrication.runStep(deltaPlan(["[visual] Boutons plus grands."], 2)[0]!);
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.attempts, 1);
  assert.match(outcome.report, /verrouillé.*contredit/);
  assert.match(outcome.report, /test\/core\/old_test\.dart/);
  assert.deepEqual(locked.at(-1), ["test/core/old_test.dart"]);
  assert.equal(project.readJournal().filter((e) => e.kind === "agentRun").length, 2);
});

test("tests déverrouillés : le relecteur reçoit les anciennes versions des tests modifiés ou supprimés", async () => {
  const contexts: ReviewContext[] = [];
  const reviewer: TestReviewer = {
    review: async (_spec, _tests, context) => {
      contexts.push(context ?? {});
      return { compliant: true, issues: [], outOfScope: [] };
    },
  };
  const { fabrication } = await improvement((dir) => {
    rmSync(join(dir, "test/core/old_test.dart"));
    write(dir, "test/core/new_test.dart", "void main() {}\n");
  }, reviewer);
  assert.equal((await fabrication.runStep(deltaPlan(["[rule] Piste de 40 cases."], 2)[0]!)).ok, true);
  const previous = contexts.at(-1)!.previousTests!;
  assert.deepEqual(previous.map((f) => f.path), ["test/core/old_test.dart"]);
  assert.match(previous[0]!.content, /piste de 50 cases/);
});

test("amélioration sans effet sur le noyau : l'étape des tests passe sans modification", async () => {
  for (const change of ["[visual] Boutons plus grands.", "[rule] Un bouton pour rejouer."]) {
    const { project, fabrication } = await improvement(() => {});
    const before = project.readMeta().lockedFiles["test/core/old_test.dart"];
    const outcome = await fabrication.runStep(deltaPlan([change], 2)[0]!);
    assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.report);
    assert.equal(project.readMeta().lockedFiles["test/core/old_test.dart"], before);
  }
});

test("test contesté corrigé par un adulte : la reprise prend sa nouvelle empreinte", async () => {
  let reviews = 0;
  const { project, fabrication } = await improvement((dir) => write(dir, "test/core/new_test.dart", "void main() {}\n"), {
    review: async () =>
      ++reviews === 2
        ? { compliant: false, issues: ["old_test.dart attend 50 cases"], outOfScope: [], lockedContradictions: ["test/core/old_test.dart"] }
        : { compliant: true, issues: [], outOfScope: [] },
  });
  const step = deltaPlan(["[visual] Boutons plus grands."], 2)[0]!;
  const blocked = await fabrication.runStep(step);
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.match(blocked.report, /git commit/);

  write(project.sourceDir, "test/core/old_test.dart", "// corrigé par un adulte\nvoid main() {}\n");
  await new Git(new NodeCommandRunner(), project.sourceDir).commitAll("Correction d'un test");
  const outcome = await fabrication.runStep(step);
  assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.report);
  assert.ok(project.readJournal().some((e) => e.kind === "relockedByAdult"));
  assert.deepEqual(project.readMeta().contestedTests, []);
});

test("relecteur : les anciens tests sont transmis avec la consigne de ne rien perdre", async () => {
  const { LlmTestReviewer } = await import("../src/pipeline/testReviewer.ts");
  const calls: Array<{ model: string; messages: unknown[] }> = [];
  const reviewer = new LlmTestReviewer(fakeLlm([{ compliant: true, issues: [] }], calls));
  await reviewer.review("spec", [], { previousTests: [{ path: "test/core/old_test.dart", content: "expect(a, 50);" }] });
  const messages = calls[0]!.messages as Array<{ content: string }>;
  assert.match(messages[0]!.content, /\(E\) Seulement si une section <anciens_tests>/);
  assert.match(messages[1]!.content, /<anciens_tests>\n--- test\/core\/old_test\.dart\nexpect\(a, 50\);/);
});

test("modèle injoignable : arrêt dès le premier essai, avec la cause dans le rapport", async () => {
  let call = 0;
  const { runner, project, fabrication, events } = await setup({
    agent: () => {
      call++;
      return [JSON.stringify({ type: "error", error: { type: "provider.transport", message: "ECONNREFUSED: Unable to connect." } })];
    },
    verify: () => verifyOutput({}),
  });
  // Le faux sbx rend toujours le code 0 : l'agent en échec est simulé sur sa seule commande.
  const run = runner.run.bind(runner);
  runner.run = async (command, args, options) => {
    const result = await run(command, args, options);
    return args[0] === "exec" && args.includes("opencode") ? { ...result, exitCode: 1 } : result;
  };
  const outcome = await fabrication.runPlan([STEP_CORE]);
  assert.equal(outcome.ok, false);
  assert.equal(call, 1);
  const need = events.find((e) => e.type === "needsAdult");
  assert.ok(need?.type === "needsAdult" && /injoignable.*\n?.*ECONNREFUSED/s.test(need.report));
  assert.equal(project.readJournal().filter((e) => e.kind === "attemptRejected").length, 1);
});

test("confier les clés : rien au proxy pour un modèle local, et l'ancien secret est retiré", async () => {
  const runner = new FakeSandboxRunner({} as never);
  runner.secrets = [{ scope: "global", targets: ["127.0.0.1"], env: "JUEGO_LLM_KEY_TEST", placeholder: "sbx-cs-ancien" }];
  const llm = { ...TEST_CONFIG.llm, providers: [{ id: "test", baseUrl: "http://127.0.0.1:8080/v1", apiKeyEnv: "TEST_KEY" }] };
  const factory = new Factory({ ...TEST_CONFIG, llm, projectsDir: makeTempDir("juego-projets-") }, runner, { env: { TEST_KEY: "cle" } });
  await factory.installSandboxAccess();
  const commands = runner.commands.map((c) => c.join(" "));
  assert.ok(commands.includes("sbx secret rm --placeholder sbx-cs-ancien -f"));
  assert.ok(commands.includes("sbx policy allow network localhost:8080"));
  assert.ok(!commands.some((c) => c.includes("set-custom") || c.includes("settings")));
});
