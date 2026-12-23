import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CommandRunner, runChecked } from "../process/runner.ts";
import type { HostPlatform, Project } from "../storage/projectStore.ts";

export interface BuildResult {
  ok: boolean;
  /** Dossier copié dans builds/vN/<plateforme>/. */
  outputDir?: string;
  /** Chemin de l'exécutable (ou du bundle .app sur macOS). */
  executable?: string;
  log: string;
}

/** Dossier produit par `flutter build <plateforme> --release`, relatif au projet. */
export function releaseBundleDir(platform: HostPlatform): string[] {
  switch (platform) {
    case "linux":
      return [join("build", "linux", "x64", "release", "bundle"), join("build", "linux", "arm64", "release", "bundle")];
    case "windows":
      return [join("build", "windows", "x64", "runner", "Release"), join("build", "windows", "arm64", "runner", "Release")];
    case "macos":
      return [join("build", "macos", "Build", "Products", "Release")];
  }
}

export function executableIn(dir: string, platform: HostPlatform, dartPackage: string): string | undefined {
  if (platform === "macos") {
    const app = readdirSync(dir).find((f) => f.endsWith(".app"));
    return app ? join(dir, app) : undefined;
  }
  const name = platform === "windows" ? `${dartPackage}.exe` : dartPackage;
  return existsSync(join(dir, name)) ? join(dir, name) : undefined;
}

/**
 * Construit le jeu pour la machine hôte, à partir du code DÉJÀ vérifié et
 * fusionné. Les contrôles statiques ont interdit tout ce qui s'exécute pendant
 * un build (dossiers hook/, plateformes modifiées, dépendances hors liste).
 */
export class HostBuilder {
  constructor(
    private readonly runner: CommandRunner,
    private readonly flutterCommand: string,
  ) {}

  /**
   * Le build se fait dans un clone temporaire de la révision courante : `flutter
   * pub get` et `flutter build` réécrivent des fichiers verrouillés
   * (analysis_options.yaml, linux/flutter/generated_*) qu'il ne faut pas
   * retrouver dans le dépôt du jeu.
   */
  async build(project: Project, iteration: number, onLine?: (line: string) => void): Promise<BuildResult> {
    const workDir = mkdtempSync(join(tmpdir(), "juego-build-"));
    try {
      return await this.buildIn(project, iteration, workDir, onLine);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }

  private async buildIn(project: Project, iteration: number, workDir: string, onLine?: (line: string) => void): Promise<BuildResult> {
    const meta = project.readMeta();
    const platform = meta.hostPlatform;
    const cwd = join(workDir, "jeu");
    await runChecked(this.runner, "git", ["clone", "--quiet", project.sourceDir, cwd]);
    const logs: string[] = [];
    const collect = (line: string) => {
      logs.push(line);
      onLine?.(line);
    };
    for (const args of [["pub", "get"], ["build", platform, "--release"]]) {
      const result = await this.runner.run(this.flutterCommand, args, { cwd, onStdoutLine: collect, onStderrLine: collect, timeoutMs: 30 * 60_000 });
      if (result.exitCode !== 0) return { ok: false, log: logs.slice(-200).join("\n") };
    }
    const bundle = releaseBundleDir(platform).map((d) => join(cwd, d)).find((d) => existsSync(d));
    if (!bundle) return { ok: false, log: `Dossier de build introuvable pour ${platform}.\n${logs.slice(-50).join("\n")}` };
    const outputDir = join(project.buildsDir, `v${iteration}`, platform);
    rmSync(outputDir, { recursive: true, force: true });
    mkdirSync(outputDir, { recursive: true });
    cpSync(bundle, outputDir, { recursive: true });
    const executable = executableIn(outputDir, platform, meta.dartPackage);
    if (!executable) return { ok: false, log: "Exécutable introuvable après le build." };
    const commit = await project.sourceGit.head();
    project.updateMeta((m) => ({
      ...m,
      builds: [...m.builds.filter((b) => b.iteration !== iteration), { iteration, platform, path: executable, commit, createdAt: new Date().toISOString() }],
    }));
    project.journal({ kind: "build", iteration, platform, executable, commit });
    return { ok: true, outputDir, executable, log: logs.slice(-50).join("\n") };
  }
}

/** Dernière version web disponible d'un projet, s'il y en a une. */
export function webBuildDir(project: Project): { dir: string; iteration: number } | undefined {
  return [...project.readMeta().builds]
    .reverse()
    .map((b) => ({ dir: join(project.buildsDir, `v${b.iteration}`, "web"), iteration: b.iteration }))
    .find(({ dir }) => existsSync(join(dir, "index.html")));
}

export interface WebBuildResult {
  ok: boolean;
  log: string;
  /** La compilation web a buté sur le code du jeu. */
  compileError?: boolean;
}

/**
 * Construit la version web d'une révision déjà construite pour l'ordinateur. La
 * plateforme web et la police sont ajoutées dans un clone temporaire : le dépôt
 * du jeu ne change pas.
 */
export class WebBuilder {
  constructor(
    private readonly runner: CommandRunner,
    private readonly flutterCommand: string,
  ) {}

  async build(project: Project, iteration: number, commit: string): Promise<WebBuildResult> {
    const workDir = mkdtempSync(join(tmpdir(), "juego-web-"));
    const logs: string[] = [];
    let compiling = false;
    try {
      const meta = project.readMeta();
      const cwd = join(workDir, "jeu");
      await runChecked(this.runner, "git", ["clone", "--quiet", project.sourceDir, cwd]);
      await runChecked(this.runner, "git", ["-C", cwd, "checkout", "--quiet", commit]);
      const collect = (line: string) => void logs.push(line);
      const flutter = async (args: string[]) => {
        const result = await this.runner.run(this.flutterCommand, args, { cwd, onStdoutLine: collect, onStderrLine: collect, timeoutMs: 30 * 60_000 });
        if (result.exitCode !== 0) throw new Error(`flutter ${args[0]} a échoué.`);
        return result;
      };
      await flutter(["create", "--platforms", "web", "--project-name", meta.dartPackage, "--empty", "--no-pub", cwd]);
      const version = await flutter(["--version", "--machine"]);
      embedRoboto(cwd, (JSON.parse(version.stdout.slice(version.stdout.indexOf("{"))) as { flutterRoot: string }).flutterRoot);
      await flutter(["pub", "get"]);
      compiling = true;
      await flutter(["build", "web", "--release", "--no-web-resources-cdn", "--base-href", `/${meta.slug}/`]);
      compiling = false;
      const bundle = join(cwd, "build", "web");
      if (!existsSync(join(bundle, "index.html"))) throw new Error("Dossier de build web introuvable.");
      const outputDir = join(project.buildsDir, `v${iteration}`, "web");
      // Copie à côté puis renommage : une version incomplète n'est jamais servie.
      rmSync(`${outputDir}.tmp`, { recursive: true, force: true });
      mkdirSync(join(project.buildsDir, `v${iteration}`), { recursive: true });
      cpSync(bundle, `${outputDir}.tmp`, { recursive: true });
      rmSync(outputDir, { recursive: true, force: true });
      renameSync(`${outputDir}.tmp`, outputDir);
      project.journal({ kind: "webBuild", iteration, ok: true });
      return { ok: true, log: logs.slice(-50).join("\n") };
    } catch (error) {
      const log = [...logs.slice(-200), (error as Error).message].join("\n");
      project.journal({ kind: "webBuild", iteration, ok: false, log });
      // Une erreur située dans lib/ vient du code du jeu : l'agent peut la corriger, contrairement à une panne d'outil.
      return { ok: false, log, compileError: compiling && /\blib\/[\w/]+\.dart:\d+:\d+/.test(log) };
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }
}

/** Sans police embarquée, Flutter web télécharge Roboto sur Internet : sans elle, les textes manqueraient. */
function embedRoboto(cwd: string, flutterRoot: string): void {
  const source = join(realpathSync(flutterRoot), "bin", "cache", "artifacts", "material_fonts");
  const fonts = ["Roboto-Regular.ttf", "Roboto-Medium.ttf", "Roboto-Bold.ttf"];
  mkdirSync(join(cwd, "web_fonts"), { recursive: true });
  for (const font of fonts) cpSync(join(source, font), join(cwd, "web_fonts", font));
  const path = join(cwd, "pubspec.yaml");
  const declaration = ["flutter:", "  fonts:", "    - family: Roboto", "      fonts:", "        - asset: web_fonts/Roboto-Regular.ttf", "        - asset: web_fonts/Roboto-Medium.ttf", "          weight: 500", "        - asset: web_fonts/Roboto-Bold.ttf", "          weight: 700"].join("\n");
  writeFileSync(path, readFileSync(path, "utf8").replace(/^flutter:[ \t]*$/m, declaration));
}

/** Lance le jeu et attend sa fermeture ; la sortie d'erreur est gardée pour les retours de l'enfant. */
export class GameLauncher {
  constructor(private readonly runner: CommandRunner) {}

  async launch(project: Project, executable: string, platform: HostPlatform): Promise<{ exitCode: number; stderrTail: string }> {
    const command = platform === "macos" ? "open" : executable;
    const args = platform === "macos" ? ["-W", "-n", executable] : [];
    project.journal({ kind: "gameLaunched", executable });
    const result = await this.runner.run(command, args);
    const stderrTail = result.stderr.split("\n").slice(-80).join("\n");
    project.journal({ kind: "gameClosed", exitCode: result.exitCode, crashed: result.exitCode !== 0, stderrTail });
    return { exitCode: result.exitCode, stderrTail };
  }
}
