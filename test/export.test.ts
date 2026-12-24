import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { inflateRawSync } from "node:zlib";
import type { FactoryConfig } from "../src/config.ts";
import { Factory, type FactoryOptions } from "../src/factory.ts";
import { type ExportTarget, guideText } from "../src/pipeline/exportTargets.ts";
import { type CommandRunner, NodeCommandRunner, type RunOptions, type RunResult } from "../src/process/runner.ts";
import { ParentAuth } from "../src/server/parentAuth.ts";
import { startServer } from "../src/server/server.ts";
import { TEST_CONFIG } from "./helpers/fakeLlm.ts";
import { makeTempDir } from "./helpers/tmp.ts";

const result = (exitCode = 0, stdout = "", stderr = ""): RunResult => ({ exitCode, stdout, stderr, stdoutBuffer: Buffer.from(stdout), timedOut: false });
const put = (path: string, content: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};

interface Fake {
  calls: Array<{ command: string; args: string[]; env?: RunOptions["env"] }>;
  buildError?: string;
  missing?: string;
  /** Dossier `%LOCALAPPDATA%` d'un Windows simulé ; absent, WSL n'a pas de Flutter côté Windows. */
  windowsAppData?: string;
  packed?: string[];
}

/** Flutter est simulé ; le reste (git, tar) est réel. */
function fakeRunner(fake: Fake): CommandRunner {
  const real = new NodeCommandRunner();
  return {
    run: async (command, args, options) => {
      fake.calls.push({ command, args, env: options?.env });
      if (command === fake.missing) throw new Error(`spawn ${command} ENOENT`);
      const cwd = options?.cwd ?? "";
      if (command === "cmd.exe") {
        if (args.includes("where")) return result();
        if (args.includes("echo")) {
          // Sans /u, cmd.exe répond dans la page de code de la console.
          const stdoutBuffer = Buffer.from("C:\\Users\\Jérôme\\AppData\\Local\r\n", args.includes("/u") ? "utf16le" : "latin1");
          return { ...result(), stdoutBuffer, stdout: stdoutBuffer.toString("utf8") };
        }
        if (args.includes("build")) put(join(cwd, "build", "windows", "x64", "runner", "Release", "l_ile.exe"), "exe");
        return result();
      }
      if (command === "wslpath") {
        assert.equal(args[1], "C:\\Users\\Jérôme\\AppData\\Local");
        return result(0, `${fake.windowsAppData}\n`);
      }
      if (command === "ditto") {
        const folder = args.at(-2)!;
        fake.packed = readdirSync(join(folder, "jeu")).sort();
        writeFileSync(args.at(-1)!, "ZIP");
        return result();
      }
      if (command === "flutter") {
        if (args[0] === "--version") return result(0, JSON.stringify({ frameworkVersion: "3.50.3" }));
        if (args[0] === "create" && args[2] === "android") put(join(cwd, "android", "app", "src", "main", "AndroidManifest.xml"), '<application android:label="x">');
        if (args[0] !== "build") return result();
        if (fake.buildError) return result(1, "", fake.buildError);
        if (args[1] === "apk") {
          assert.match(readFileSync(join(cwd, "android", "app", "src", "main", "AndroidManifest.xml"), "utf8"), /android:label="L’île"/);
          put(join(cwd, "build", "app", "outputs", "flutter-apk", "app-release.apk"), "APK");
        } else if (args[1] === "macos") {
          const release = join(cwd, "build", "macos", "Build", "Products", "Release");
          put(join(release, "l_ile.app", "Contents", "MacOS", "l_ile"), "binaire");
          put(join(release, "l_ile.app.dSYM", "Contents", "Info.plist"), "débogage");
          put(join(release, "FlutterMacOS.framework", "FlutterMacOS"), "cadre");
        } else put(join(cwd, "build", "linux", "x64", "release", "bundle", "l_ile"), "binaire");
        return result();
      }
      return real.run(command, args, options);
    },
  };
}

async function setup(options: { factory?: FactoryOptions } = {}) {
  const fake: Fake = { calls: [] };
  const config: FactoryConfig = {
    ...TEST_CONFIG,
    projectsDir: makeTempDir("export-"),
  };
  const factory = new Factory(config, fakeRunner(fake), { env: { TEST_KEY: "k" }, exportHost: "linux", ...options.factory });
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
  assert.equal((await attempt("macos")).kind, "tool");

  assert.equal(factory.exportKidState(slug), "failed");
  assert.throws(() => factory.exportDownload(slug, "android"), /Aucune archive/);
  const failures = project.readJournal().filter((e) => e.step === "echec");
  assert.equal(failures.length, 5);
  assert.ok(failures.every((e) => typeof e.reason === "string"));
  const overview = await factory.exportOverview(slug);
  assert.equal(overview.targets.find((t) => t.target === "macos")?.record?.failure?.kind, "tool");
});

test("cible impossible à construire ici : refusée sans que les sources quittent l'ordinateur", async () => {
  const { fake, factory, slug } = await setup();
  const overview = await factory.exportOverview(slug);
  for (const target of ["windows", "macos"] as const) {
    assert.equal(overview.targets.find((t) => t.target === target)?.method, "unavailable");
    fake.calls.length = 0;
    const record = await factory.exportGame(slug, target);
    assert.equal(record.status, "failed");
    assert.match(record.failure!.message, /ne peut pas être construite/);
    assert.deepEqual(fake.calls, [], "aucune commande lancée");
  }
});

test("macOS sur place : seule l'application entre dans l'archive", async () => {
  const { fake, factory, slug } = await setup({ factory: { exportHost: "macos" } });
  const record = await factory.exportGame(slug, "macos");
  assert.equal(record.status, "ready", record.failure?.technical);
  assert.deepEqual(fake.packed, ["l_ile.app"]);
});

test("Windows depuis WSL : un nom d'utilisateur accentué est bien lu", async () => {
  const { fake, factory, slug } = await setup({ factory: { env: { TEST_KEY: "k", WSL_DISTRO_NAME: "Ubuntu" } } });
  fake.windowsAppData = makeTempDir("appdata-");
  mkdirSync(join(fake.windowsAppData, "Temp"));
  const record = await factory.exportGame(slug, "windows");
  assert.equal(record.status, "ready", record.failure?.technical);
});

test("un nettoyage impossible ne fait pas échouer un emballage réussi", async (t) => {
  const { factory, project, slug } = await setup();
  const rmSync = fs.rmSync;
  t.mock.method(fs, "rmSync", (path: string, options?: fs.RmOptions) => {
    if (path.includes("juego-export-")) throw new Error("EBUSY: resource busy or locked");
    rmSync(path, options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  assert.equal((await factory.exportGame(slug, "linux")).status, "ready");
  assert.ok(steps(project).includes("nettoyage"));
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
