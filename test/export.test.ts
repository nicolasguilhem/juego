import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { inflateRawSync } from "node:zlib";
import type { FactoryConfig } from "../src/config.ts";
import { Factory, type FactoryOptions } from "../src/factory.ts";
import { type ExportTarget, guideText, installGuide } from "../src/pipeline/exportTargets.ts";
import { type CommandRunner, NodeCommandRunner, type RunOptions, type RunResult } from "../src/process/runner.ts";
import { ParentAuth } from "../src/server/parentAuth.ts";
import { startServer } from "../src/server/server.ts";
import { TEST_CONFIG } from "./helpers/fakeLlm.ts";
import { makeTempDir } from "./helpers/tmp.ts";

const TOKEN = "gho_jeton_secret";
const result = (exitCode = 0, stdout = "", stderr = ""): RunResult => ({ exitCode, stdout, stderr, stdoutBuffer: Buffer.from(stdout), timedOut: false });
const put = (path: string, content: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};

interface Fake {
  calls: Array<{ command: string; args: string[]; env?: RunOptions["env"] }>;
  buildError?: string;
  missing?: string;
  privateRepo: boolean;
  conclusion: string;
  workflow?: string;
  pushedManual?: string;
}

/** Flutter, gh et les envois git sont simulés ; le reste (git, tar) est réel. */
function fakeRunner(fake: Fake): CommandRunner {
  const real = new NodeCommandRunner();
  return {
    run: async (command, args, options) => {
      fake.calls.push({ command, args, env: options?.env });
      if (command === fake.missing) throw new Error(`spawn ${command} ENOENT`);
      const cwd = options?.cwd ?? "";
      if (command === "flutter") {
        if (args[0] === "--version") return result(0, JSON.stringify({ frameworkVersion: "3.50.3" }));
        if (args[0] === "create" && args[2] === "android") put(join(cwd, "android", "app", "src", "main", "AndroidManifest.xml"), '<application android:label="x">');
        if (args[0] !== "build") return result();
        if (fake.buildError) return result(1, "", fake.buildError);
        if (args[1] === "apk") {
          assert.match(readFileSync(join(cwd, "android", "app", "src", "main", "AndroidManifest.xml"), "utf8"), /android:label="L’île"/);
          put(join(cwd, "build", "app", "outputs", "flutter-apk", "app-release.apk"), "APK");
        } else put(join(cwd, "build", "linux", "x64", "release", "bundle", "l_ile"), "binaire");
        return result();
      }
      if (command === "gh") {
        if (args[0] === "repo") return result(0, JSON.stringify({ isPrivate: fake.privateRepo }));
        if (args[1] === "list") return result(0, JSON.stringify([{ databaseId: 7, status: "completed", conclusion: fake.conclusion }]));
        if (args[1] === "view") return result(0, `lib/core/regles.dart:3:5: Error: oups ${TOKEN}`);
        if (args[1] === "download") {
          const workflow = fake.workflow!;
          put(join(args[args.indexOf("--dir") + 1]!, /path: out\/(\S+)/.exec(workflow)![1]!), "ARCHIVE DISTANTE");
        }
        return result();
      }
      if (command === "git" && args.includes("push")) {
        if (!args.includes("--delete")) {
          fake.workflow = readFileSync(join(cwd, ".github", "workflows", "juego-export.yml"), "utf8");
          fake.pushedManual = readFileSync(join(cwd, "INSTALLATION.txt"), "utf8");
        }
        return result();
      }
      return real.run(command, args, options);
    },
  };
}

async function setup(options: { github?: boolean; factory?: FactoryOptions } = {}) {
  const fake: Fake = { calls: [], privateRepo: true, conclusion: "success" };
  const config: FactoryConfig = {
    ...TEST_CONFIG,
    projectsDir: makeTempDir("export-"),
    export: { github: options.github ? { repo: "moi/jeux", tokenEnv: "GH_JEU" } : { repo: "", tokenEnv: "" } },
  };
  const factory = new Factory(config, fakeRunner(fake), { env: { TEST_KEY: "k", GH_JEU: TOKEN }, exportHost: "linux", exportPollMs: 1, ...options.factory });
  const project = await factory.createProject("L'île");
  const slug = project.readMeta().slug;
  const git = new NodeCommandRunner();
  const identity = ["-C", project.sourceDir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"];
  await git.run("git", ["init", "--quiet", project.sourceDir]);
  put(join(project.sourceDir, "lib", "main.dart"), "void main() {}");
  await git.run("git", [...identity, "add", "--all"]);
  await git.run("git", [...identity, "commit", "--quiet", "-m", "jeu"]);
  const commit = await project.sourceGit.head();
  project.updateMeta((m) => ({
    ...m,
    state: { ...m.state, phase: "playtest", iteration: 1 },
    builds: [{ iteration: 1, platform: "linux", path: "jeu", commit, createdAt: new Date().toISOString() }],
  }));
  return { fake, factory, project, slug, config };
}

/** Lit les entrées d'un zip par son répertoire central. */
function unzip(path: string): Map<string, string> {
  const data = readFileSync(path);
  const end = data.length - 22;
  const files = new Map<string, string>();
  let at = data.readUInt32LE(end + 16);
  for (let i = 0; i < data.readUInt16LE(end + 10); i++) {
    const size = data.readUInt32LE(at + 20);
    const nameLength = data.readUInt16LE(at + 28);
    const local = data.readUInt32LE(at + 42);
    const name = data.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    const start = local + 30 + data.readUInt16LE(local + 26);
    files.set(name, inflateRawSync(data.subarray(start, start + size)).toString("utf8"));
    at += 46 + nameLength;
  }
  return files;
}

const steps = (project: { readJournal(): Array<Record<string, unknown>> }) =>
  project.readJournal().filter((e) => e.kind === "export").map((e) => e.step);

test("Android : l'archive contient seulement l'APK et le manuel affiché, chaque étape est journalisée", async () => {
  const { factory, project, slug } = await setup();
  factory.requestExport(slug);
  assert.equal(factory.exportKidState(slug), "requested");
  const record = await factory.exportGame(slug, "android");
  assert.equal(record.status, "ready", record.failure?.technical);
  assert.equal(factory.exportKidState(slug), "ready");

  const { path, guide } = factory.exportDownload(slug, "android");
  const files = unzip(path);
  assert.deepEqual([...files.keys()].sort(), [`${slug}-v1-android/INSTALLATION.txt`, `${slug}-v1-android/${slug}.apk`]);
  assert.equal(files.get(`${slug}-v1-android/INSTALLATION.txt`)!.replaceAll("\r\n", "\n"), guideText(guide));
  assert.deepEqual(steps(project), ["demande", "validation", "preparation", "compilation", "archive", "reussite", "telechargement"]);
  assert.equal(project.readMeta().state.phase, "playtest", "aucune transition d'état");
});

test("Linux sur place : tar.gz avec le jeu et le manuel", async () => {
  const { factory, project, slug } = await setup();
  assert.equal((await factory.exportGame(slug, "linux")).status, "ready");
  const { path } = factory.exportDownload(slug, "linux");
  const listed = await new NodeCommandRunner().run("tar", ["-tzf", path]);
  const base = `${slug}-v1-linux`;
  assert.deepEqual(listed.stdout.split("\n").filter((l) => l && !l.endsWith("/")).sort(), [`${base}/INSTALLATION.txt`, `${base}/jeu/l_ile`]);
  assert.ok(existsSync(join(project.root, "exports", "v1", `${base}.tar.gz`)));
});

test("échecs : raison et conseil selon la cause, demande gardée, rien à télécharger", async () => {
  const { fake, factory, project, slug } = await setup();
  factory.requestExport(slug);
  const attempt = async (target: ExportTarget) => (await factory.exportGame(slug, target)).failure!;

  fake.buildError = "[!] No Android SDK found.";
  assert.equal((await attempt("android")).kind, "tool");
  fake.buildError = "lib/core/regles.dart:3:5: Error: oups";
  assert.equal((await attempt("android")).kind, "code");
  fake.buildError = "SocketException: Failed host lookup";
  assert.equal((await attempt("android")).kind, "network");
  fake.buildError = undefined;
  fake.missing = "flutter";
  assert.equal((await attempt("linux")).kind, "tool");
  fake.missing = undefined;
  const unconfigured = await attempt("macos");
  assert.equal(unconfigured.kind, "config");
  assert.match(unconfigured.advice, /Configuration/);

  assert.equal(factory.exportKidState(slug), "failed");
  assert.throws(() => factory.exportDownload(slug, "android"), /Aucune archive/);
  const failures = project.readJournal().filter((e) => e.step === "echec");
  assert.equal(failures.length, 5);
  assert.ok(failures.every((e) => typeof e.reason === "string"));
  const overview = await factory.exportOverview(slug);
  assert.equal(overview.targets.find((t) => t.target === "macos")?.record?.failure?.kind, "config");
});

test("GitHub : révision seule sur une branche temporaire, manuel joint, jeton absent des fichiers", async () => {
  const { fake, factory, project, slug } = await setup({ github: true });
  const record = await factory.exportGame(slug, "windows");
  assert.equal(record.status, "ready", record.failure?.technical);
  assert.equal(readFileSync(factory.exportDownload(slug, "windows").path, "utf8"), "ARCHIVE DISTANTE");
  assert.match(fake.workflow!, /runs-on: windows-latest/);
  assert.match(fake.workflow!, /flutter build windows --release/);
  assert.equal(fake.pushedManual, guideText(installGuide("windows", project.readMeta())));
  assert.ok(fake.calls.some((c) => c.args.includes("--delete")), "branche supprimée");
  assert.deepEqual(steps(project), ["validation", "preparation", "envoi", "compilation", "recuperation", "reussite", "telechargement"]);
  assert.ok(!fake.calls.some((c) => c.args.join(" ").includes(TOKEN)), "le jeton ne passe jamais en argument");

  fake.conclusion = "failure";
  const failed = await factory.exportGame(slug, "macos");
  assert.equal(failed.failure?.kind, "code");
  assert.match(failed.failure!.technical, /\*\*\*/);
  assert.ok(!readFileSync(project.journalPath, "utf8").includes(TOKEN));
  assert.ok(!readFileSync(join(project.root, "exports", "etat.json"), "utf8").includes(TOKEN));

  fake.privateRepo = false;
  assert.match((await factory.exportGame(slug, "macos")).failure!.message, /public/);
});

test("phases : on n'emballe pas un jeu en cours d'amélioration, ni une cible inconnue", async () => {
  const { factory, project, slug } = await setup();
  assert.throws(() => factory.exportGame(slug, "ios"), /Cible inconnue/);
  project.updateMeta((m) => ({ ...m, state: { ...m.state, phase: "implementing" } }));
  assert.throws(() => factory.requestExport(slug), /pas prêt/);
  assert.throws(() => factory.exportGame(slug, "android"), /pas prêt/);
});

test("interface : l'enfant demande, seul le parent valide, voit la raison et télécharge", async () => {
  const { fake, config, slug } = await setup();
  const auth = new ParentAuth(join(makeTempDir("parent-"), "parent.json"));
  const factory = new Factory(config, fakeRunner(fake), { env: { TEST_KEY: "k" }, exportHost: "linux" });
  const port = 45000 + Math.floor(Math.random() * 1000);
  const server = await startServer(factory, port, { auth });
  const base = `http://127.0.0.1:${port}`;
  try {
    const token = /const TOKEN = "([0-9a-f]+)"/.exec(await (await fetch(base)).text())![1]!;
    const post = (path: string, body: unknown, session?: string) =>
      fetch(`${base}${path}`, {
        method: "POST",
        headers: { "X-Juego-Token": token, "Content-Type": "application/json", ...(session ? { "X-Juego-Parent": session } : {}) },
        body: JSON.stringify(body),
      });
    const parent = `/api/parent/projets/${slug}/export`;
    assert.equal((await post(`/api/projets/${slug}/emporter`, {})).status, 200);
    for (const path of [parent, `${parent}/valider`, `${parent}/telecharger`]) assert.equal((await post(path, { target: "android" })).status, 401);
    const { session } = (await (await post("/api/parent/code", { code: "tournesol", setup: auth.setupToken })).json()) as { session: string };

    const settled = async () => {
      while (factory.isExporting(slug)) await new Promise((done) => setTimeout(done, 10));
    };
    fake.buildError = "[!] No Android SDK found.";
    assert.equal((await post(`${parent}/valider`, { target: "android" }, session)).status, 202);
    await settled();
    const kid = await (await fetch(`${base}/api/projets/${slug}`)).text();
    assert.equal((JSON.parse(kid) as { exportState: string }).exportState, "failed");
    assert.ok(!kid.includes("Android SDK"), "aucune raison technique côté enfant");
    const seen = (await (await post(parent, {}, session)).json()) as { targets: Array<{ target: string; record?: { failure?: { technical: string } } }> };
    assert.equal(seen.targets.length, 4);
    assert.match(seen.targets.find((t) => t.target === "android")!.record!.failure!.technical, /Android SDK/);

    fake.buildError = undefined;
    await post(`${parent}/valider`, { target: "android" }, session);
    await settled();
    const download = await post(`${parent}/telecharger`, { target: "android" }, session);
    assert.equal(download.status, 200);
    assert.match(download.headers.get("content-disposition")!, /-v1-android\.zip/);
    assert.equal(Buffer.from(await download.arrayBuffer()).readUInt32LE(0), 0x04034b50);
  } finally {
    await server.close();
  }
});
