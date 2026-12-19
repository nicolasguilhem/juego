import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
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
    const workDir = mkdtempSync(join(tmpdir(), "usine-build-"));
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
      builds: [...m.builds, { iteration, platform, path: executable, commit, createdAt: new Date().toISOString() }],
    }));
    project.journal({ kind: "build", iteration, platform, executable, commit });
    return { ok: true, outputDir, executable, log: logs.slice(-50).join("\n") };
  }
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
