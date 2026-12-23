import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { stationOf } from "../src/domain/factoryState.ts";
import { Factory } from "../src/factory.ts";
import { initialPlan } from "../src/pipeline/plan.ts";
import { type CommandRunner, NodeCommandRunner } from "../src/process/runner.ts";
import { startServer } from "../src/server/server.ts";
import { TEST_CONFIG } from "./helpers/fakeLlm.ts";
import { makeTempDir } from "./helpers/tmp.ts";

const ARCH = new URL("../docs/exemples/architecture-technique.md", import.meta.url);
const SPEC = new URL("../docs/exemples/specification-mastermind.md", import.meta.url);

/** Flutter simulé ; git reste le vrai binaire. `web` décide du sort de la construction web. */
function flutterRunner(outcome: { web: boolean }): CommandRunner {
  const real = new NodeCommandRunner();
  const root = makeTempDir("flutter-");
  const fonts = join(root, "bin", "cache", "artifacts", "material_fonts");
  mkdirSync(fonts, { recursive: true });
  for (const font of ["Regular", "Medium", "Bold"]) writeFileSync(join(fonts, `Roboto-${font}.ttf`), "police");
  return {
    run: async (command, args, options) => {
      if (command !== "flutter") return real.run(command, args, options);
      const cwd = options?.cwd ?? "";
      const out = (stdout = "", exitCode = 0) => ({ exitCode, stdout, stderr: "", stdoutBuffer: Buffer.from(stdout), timedOut: false });
      if (args[0] === "--version") return out(JSON.stringify({ flutterRoot: root }));
      if (args[0] === "create" && args.includes("web")) writeFileSync(join(cwd, "pubspec.yaml"), "name: jeu\nflutter:\n");
      if (args[0] === "build" && args[1] === "linux") {
        const bundle = join(cwd, "build", "linux", "x64", "release", "bundle");
        mkdirSync(bundle, { recursive: true });
        writeFileSync(join(bundle, "jeu"), "binaire");
      }
      if (args[0] === "build" && args[1] === "web") {
        if (!outcome.web) return out("", 1);
        mkdirSync(join(cwd, "build", "web"), { recursive: true });
        writeFileSync(join(cwd, "build", "web", "index.html"), "<p>jeu</p>");
      }
      return out();
    },
  };
}

/** Projet à l'étape de l'assemblage : toutes les étapes de code sont déjà franchies. */
async function readyToBuild(outcome: { web: boolean }) {
  const factory = new Factory({ ...TEST_CONFIG, projectsDir: makeTempDir("amelioration-") }, flutterRunner(outcome), { env: { TEST_KEY: "k" }, rootHome: "/inexistant" });
  const project = await factory.store.create({ name: "Jeu", architecturePath: ARCH.pathname, specificationPath: SPEC.pathname, hostPlatform: "linux" });
  const { ProjectInitializer } = await import("../src/template/initializer.ts");
  const fake = new (await import("./helpers/fakeSandbox.ts")).FakeSandboxRunner({ agent: () => [], verify: () => "" });
  await new ProjectInitializer(fake, "flutter").initialize(project);
  project.updateMeta((m) => ({ ...m, completedSteps: [...new Set([...m.completedSteps, ...initialPlan().map((s) => s.id)])] }));
  project.setState({ ...project.readMeta().state, phase: "implementing", iteration: 1 });
  return { factory, project, slug: project.readMeta().slug };
}

test("fabrication : le jeu n'est prêt qu'avec sa version web, et le sondage s'ouvre sans avoir joué", async () => {
  const { factory, project, slug } = await readyToBuild({ web: true });
  assert.equal((await factory.fabricate(slug)).status, "ready");
  assert.equal(factory.webVersion(slug)?.latest, true);
  assert.equal(project.readMeta().state.phase, "playtest");
  factory.finish(slug);
  assert.equal(project.readMeta().state.phase, "done");
});

test("fabrication : une version web en échec appelle un adulte, et la reprise la reconstruit", async () => {
  const outcome = { web: false };
  const { factory, project, slug } = await readyToBuild(outcome);
  assert.equal((await factory.fabricate(slug)).status, "needsAdult");
  assert.equal(project.readMeta().state.phase, "needsAdult");
  outcome.web = true;
  factory.resumeAfterAdult(slug);
  assert.equal((await factory.fabricate(slug)).status, "ready");
});

test("frise : à partir de la version 2, la fabrication reste à la station de test", () => {
  for (const phase of ["implementing", "buildClarification", "needsAdult"] as const) {
    assert.equal(stationOf(phase, 1), "fabrication");
    assert.equal(stationOf(phase, 2), "test");
  }
});

test("améliorer : un seul envoi lance la fabrication, le second est refusé", async () => {
  const { factory, project, slug } = await readyToBuild({ web: true });
  await factory.fabricate(slug);
  project.setState({ ...project.readMeta().state, phase: "feedback" });
  writeFileSync(join(project.feedbackDir, "propositions-iteration-1.json"), JSON.stringify([{ id: "p1", kind: "bug", kidText: "Réparer", change: "réparer" }]));
  let fabrications = 0;
  let release = () => {};
  const blocked = new Promise<void>((done) => (release = done));
  factory.fabricate = async () => {
    fabrications++;
    await blocked;
    return { status: "paused", reason: "test" };
  };

  const port = 46000 + Math.floor(Math.random() * 1000);
  const server = await startServer(factory, port);
  const base = `http://127.0.0.1:${port}`;
  const token = /const TOKEN = "([0-9a-f]+)"/.exec(await (await fetch(base)).text())?.[1] ?? "";
  const choose = () => fetch(`${base}/api/projets/${slug}/retours/choix`, { method: "POST", headers: { "X-Juego-Token": token }, body: JSON.stringify({ ids: ["p1"] }) });

  const statuses = (await Promise.all([choose(), choose()])).map((r) => r.status).sort();
  assert.deepEqual(statuses, [200, 409]);
  assert.equal(fabrications, 1);
  const snapshot = (await (await fetch(`${base}/api/projets/${slug}`)).json()) as { running: boolean; task: string };
  assert.deepEqual([snapshot.running, snapshot.task], [true, "fabrication"]);
  assert.equal(project.readJournal().filter((e) => e.kind === "feedbackApplied").length, 1);
  release();
  await server.close();
});
