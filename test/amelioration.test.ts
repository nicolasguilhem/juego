import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { stationOf } from "../src/domain/factoryState.ts";
import { Factory } from "../src/factory.ts";
import { initialPlan } from "../src/pipeline/plan.ts";
import { type CommandRunner, NodeCommandRunner } from "../src/process/runner.ts";
import type { ProgressEvent } from "../src/progress/events.ts";
import { startServer } from "../src/server/server.ts";
import { FakeSandboxRunner, verifyOutput } from "./helpers/fakeSandbox.ts";
import { TEST_CONFIG } from "./helpers/fakeLlm.ts";
import { makeTempDir } from "./helpers/tmp.ts";

const ARCH = new URL("../docs/exemples/architecture-technique.md", import.meta.url);
const SPEC = new URL("../docs/exemples/specification-mastermind.md", import.meta.url);

/** Flutter simulé ; git reste le vrai binaire. `web` décide du sort de la construction web. */
function flutterRunner(outcome: { web: boolean; webOutput?: string }): CommandRunner {
  const real = new NodeCommandRunner();
  const root = makeTempDir("flutter-");
  const fonts = join(root, "bin", "cache", "artifacts", "material_fonts");
  mkdirSync(fonts, { recursive: true });
  for (const font of ["Regular", "Medium", "Bold"]) writeFileSync(join(fonts, `Roboto-${font}.ttf`), "police");
  return {
    run: async (command, args, options) => {
      if (command !== "flutter") return real.run(command, args, options);
      // La sortie d'erreur passe ligne à ligne, comme avec le vrai flutter.
      if (args[1] === "web" && !outcome.web) for (const line of (outcome.webOutput ?? "").split("\n")) options?.onStdoutLine?.(line);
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
        if (!outcome.web) return out(outcome.webOutput ?? "", 1);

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

test("fabrication : le jeu n'est prêt qu'avec sa version web, et un ancien jeu « terminé » redevient améliorable", async () => {
  const { factory, project, slug } = await readyToBuild({ web: true });
  assert.equal((await factory.fabricate(slug)).status, "ready");
  assert.equal(factory.webVersion(slug)?.latest, true);
  assert.equal(project.readMeta().state.phase, "playtest");
  const meta = JSON.parse(readFileSync(project.metaPath, "utf8"));
  meta.state.phase = "done";
  writeFileSync(project.metaPath, JSON.stringify(meta));
  assert.equal(project.readMeta().state.phase, "feedback");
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

test("version web qui ne compile pas : l'agent reçoit l'erreur, corrige, et le jeu est prêt", async () => {
  const outcome = { web: false, webOutput: "lib/ui/app.dart:3:11:\nError: The integer literal can't be represented exactly in JavaScript." };
  const flutter = flutterRunner(outcome);
  const prompts: string[] = [];
  const sandbox = new FakeSandboxRunner({
    agent: ({ dir, prompt }) => {
      prompts.push(prompt);
      writeFileSync(join(dir, "lib", "correction.dart"), "const correction = 1;\n");
      outcome.web = true;
    },
    verify: () => verifyOutput({}),
  });
  const runner: CommandRunner = { run: (command, args, options) => (command === "sbx" ? sandbox : flutter).run(command, args, options) };
  const accept = async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ decision: "accept" }) } }] }));
  const { project, slug } = await readyToBuild({ web: true });
  const factory = new Factory({ ...TEST_CONFIG, projectsDir: join(project.root, "..") }, runner, { env: { TEST_KEY: "k" }, rootHome: "/inexistant", fetch: accept });

  const result = await factory.fabricate(slug);
  assert.equal(result.status, "ready", JSON.stringify(result));
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /represented exactly in JavaScript/);
  assert.ok(project.readMeta().completedSteps.includes("web-fix-v1-1"));
  assert.equal(project.readMeta().builds.length, 1, "une seule version par itération");
});

test("jeu prêt sans version web : la cause est gardée, l'adulte relance, la page est prévenue", async () => {
  const outcome = { web: true };
  const { factory, project, slug } = await readyToBuild(outcome);
  await factory.fabricate(slug);
  const { rmSync } = await import("node:fs");
  rmSync(factory.webDir(slug)!, { recursive: true });
  const events: ProgressEvent[] = [];
  factory.bus.onProgress((e) => events.push(e));
  const settled = () => new Promise((done) => setImmediate(done));

  outcome.web = false;
  factory.ensureWeb(slug);
  await factory.webSettled(slug);
  await settled();
  assert.match(factory.webError(slug) ?? "", /flutter build a échoué/);
  assert.ok(events.some((e) => e.type === "webBuilt" && e.slug === slug));
  factory.ensureWeb(slug);
  assert.equal(factory.isPreparingWeb(slug), false, "pas de nouvel essai automatique");

  outcome.web = true;
  factory.retryWeb(slug);
  await factory.webSettled(slug);
  assert.equal(factory.webError(slug), undefined);
  assert.equal(factory.webVersion(slug)?.latest, true);
  assert.equal(project.readMeta().state.phase, "playtest");
});

test("port des jeux occupé : un autre port est ouvert et le lien de test reste proposé", async () => {
  const { factory, slug } = await readyToBuild({ web: true });
  await factory.fabricate(slug);
  const port = 47000 + Math.floor(Math.random() * 1000);
  const other = createServer();
  await new Promise<void>((done) => other.listen(port + 1, "127.0.0.1", done));
  const server = await startServer(factory, port);
  const { webUrl } = (await (await fetch(`http://127.0.0.1:${port}/api/projets/${slug}`)).json()) as { webUrl: string };
  assert.notEqual(new URL(webUrl).port, String(port + 1));
  assert.equal((await fetch(webUrl)).status, 200);
  await server.close();
  other.close();
});

test("améliorer : trois idées au maximum, elles quittent la boîte quand la version est prête", async () => {
  const { project, slug } = await readyToBuild({ web: true });
  const outcome = { web: true };
  const factory = new Factory({ ...TEST_CONFIG, projectsDir: join(project.root, "..") }, flutterRunner(outcome), { env: { TEST_KEY: "k" }, rootHome: "/inexistant" });
  await factory.fabricate(slug);
  const ideas = ["p1", "p2", "p3", "p4", "p5"].map((id) => ({ id, kind: "bug", kidText: id, change: id }));
  // Propositions d'un projet antérieur à la boîte à idées : elles sont reprises.
  writeFileSync(join(project.feedbackDir, "propositions-iteration-1.json"), JSON.stringify(ideas));
  const box = () => factory.readSnapshot(slug).ideas.map((p) => [p.id, p.inProgress ?? false]);

  const tooMany = await factory.feedbackChoose(slug, ["p1", "p2", "p3", "p4"], false);
  assert.equal(tooMany.ok, false);
  assert.equal(project.readMeta().state.iteration, 1);

  assert.equal((await factory.feedbackChoose(slug, ["p1", "p2", "p3"], false)).ok, true);
  assert.equal(project.readMeta().state.iteration, 2);
  assert.deepEqual(box(), [["p1", true], ["p2", true], ["p3", true], ["p4", false], ["p5", false]]);
  assert.throws(() => factory.feedbackForget(slug, "p1"), /en train d'être ajoutée/);
  factory.feedbackForget(slug, "p4");
  assert.deepEqual(box(), [["p1", true], ["p2", true], ["p3", true], ["p5", false]]);
});

test("améliorer : une idée en cours reste après un échec et disparaît à la reprise réussie", async () => {
  const outcome = { web: true };
  const { factory, project, slug } = await readyToBuild(outcome);
  await factory.fabricate(slug);
  writeFileSync(join(project.feedbackDir, "boite-a-idees.json"), JSON.stringify({ next: 3, ideas: [{ id: "p1", kind: "bug", kidText: "Réparer", change: "réparer", inProgress: true }, { id: "p2", kind: "bug", kidText: "Plus tard", change: "-" }] }));
  project.setState({ ...project.readMeta().state, phase: "implementing" });
  const ids = () => factory.readSnapshot(slug).ideas.map((p) => p.id);

  outcome.web = false;
  assert.equal((await factory.fabricate(slug)).status, "needsAdult");
  assert.deepEqual(ids(), ["p1", "p2"]);
  outcome.web = true;
  factory.resumeAfterAdult(slug);
  assert.equal((await factory.fabricate(slug)).status, "ready");
  assert.deepEqual(ids(), ["p2"]);
});

test("ligne de commande : choisir réussit, et la boîte à idées reste lisible une fois la version prête", async () => {
  const { project, slug } = await readyToBuild({ web: true });
  const ideas = ["p1", "p2", "p3", "p4"].map((id) => ({ id, kind: "bug", kidText: `idée ${id}`, change: id }));
  writeFileSync(join(project.feedbackDir, "propositions-iteration-1.json"), JSON.stringify(ideas));
  project.setState({ ...project.readMeta().state, phase: "feedback" });
  const config = join(makeTempDir("config-"), "config.json");
  writeFileSync(config, JSON.stringify({ ...TEST_CONFIG, projectsDir: join(project.root, "..") }));
  const juego = (...args: string[]) =>
    promisify(execFile)(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], { env: { ...process.env, JUEGO_CONFIG: config, TEST_KEY: "k" } });

  // La promesse est rejetée si le code de sortie n'est pas 0.
  const chosen = await juego("retours", slug, "--choisir", "p1,p2,p3");
  assert.match(chosen.stdout, /Changements enregistrés/);

  project.setState({ ...project.readMeta().state, phase: "playtest" });
  assert.match((await juego("retours", slug)).stdout, /idée p4/);
});

test("mes jeux : l'adresse web n'est donnée qu'aux jeux jouables, même pendant une amélioration", async () => {
  const { factory, project, slug } = await readyToBuild({ web: true });
  await factory.store.create({ name: "Brouillon", architecturePath: ARCH.pathname, specificationPath: SPEC.pathname, hostPlatform: "linux" });
  await factory.fabricate(slug);
  project.setState({ ...project.readMeta().state, phase: "implementing", iteration: 2 });
  const port = 46000 + Math.floor(Math.random() * 1000);
  const server = await startServer(factory, port);
  const { projects } = (await (await fetch(`http://127.0.0.1:${port}/api/projets`)).json()) as { projects: { slug: string; webUrl?: string }[] };
  const urls = Object.fromEntries(projects.map((p) => [p.slug, p.webUrl]));
  assert.equal(urls.brouillon, undefined);
  assert.equal((await fetch(urls[slug]!)).status, 200);

  // Une version plus récente sans version web : la liste dit laquelle « Jouer » ouvre.
  project.updateMeta((m) => ({ ...m, builds: [...m.builds, { ...m.builds[0]!, iteration: 2 }] }));
  const later = (await (await fetch(`http://127.0.0.1:${port}/api/projets`)).json()) as { projects: { slug: string; webOutdated?: boolean; webIteration?: number }[] };
  const card = later.projects.find((p) => p.slug === slug)!;
  assert.deepEqual([card.webOutdated, card.webIteration], [true, 1]);
  await server.close();
});
