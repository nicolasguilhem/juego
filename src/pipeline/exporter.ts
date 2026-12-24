import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CommandRunner, keepHeadAndTail } from "../process/runner.ts";
import type { HostPlatform, Project } from "../storage/projectStore.ts";
import { releaseBundleDir } from "./builder.ts";
import { ExportError, type ExportFailure, explain } from "./exportError.ts";
import { type ExportTarget, TARGET_LABELS, archiveName, guideText, installGuide } from "./exportTargets.ts";
import { zipDirectory } from "./zip.ts";

/**
 * Comment une cible est construite : sur place ou par le Flutter de Windows depuis
 * WSL. Les sources du jeu ne quittent jamais l'ordinateur : sinon, indisponible.
 */
export type BuildMethod = "local" | "windows" | "unavailable";

export interface ExportRecord {
  status: "running" | "ready" | "failed";
  iteration: number;
  at: string;
  file?: string;
  failure?: ExportFailure;
}

export interface ExportState {
  /** Demande de l'enfant qui attend un adulte. */
  request?: { iteration: number; at: string };
  targets: Partial<Record<ExportTarget, ExportRecord>>;
}

const statePath = (project: Project) => join(project.root, "exports", "etat.json");

export function readExportState(project: Project): ExportState {
  const path = statePath(project);
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as ExportState) : { targets: {} };
}

export function writeExportState(project: Project, state: ExportState): void {
  mkdirSync(join(project.root, "exports"), { recursive: true });
  writeFileSync(`${statePath(project)}.tmp`, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(`${statePath(project)}.tmp`, statePath(project));
}

export function archivePath(project: Project, iteration: number, file: string): string {
  return join(project.root, "exports", `v${iteration}`, file);
}

export interface ExporterOptions {
  flutterCommand: string;
  host: HostPlatform;
  env: Record<string, string | undefined>;
}

/** Emballe la version validée d'un jeu pour une cible : archive avec le jeu et son manuel, rien d'autre. */
export class Exporter {
  constructor(
    private readonly runner: CommandRunner,
    private readonly options: ExporterOptions,
  ) {}

  async method(target: ExportTarget): Promise<BuildMethod> {
    if (target === "android" || target === this.options.host) return "local";
    if (target === "windows" && this.options.host === "linux" && (await this.windowsFlutter())) return "windows";
    return "unavailable";
  }

  private async windowsFlutter(): Promise<boolean> {
    if (!this.options.env.WSL_DISTRO_NAME) return false;
    try {
      return (await this.runner.run("cmd.exe", ["/d", "/c", "where", "flutter.bat"], { cwd: "/mnt/c", timeoutMs: 30_000 })).exitCode === 0;
    } catch {
      return false;
    }
  }

  async build(project: Project, target: ExportTarget, iteration: number, commit: string, onStep: (step: string, extra?: Record<string, unknown>) => void): Promise<string> {
    const meta = project.readMeta();
    const what = TARGET_LABELS[target];
    const file = archiveName(meta.slug, iteration, target);
    const base = file.replace(/\.(zip|tar\.gz)$/, "");
    const guide = guideText(installGuide(target, meta));
    const method = await this.method(target);
    // Une cible impossible à construire ici se signale avant tout travail.
    if (method === "unavailable") {
      const needed =
        target === "windows" && this.options.host === "linux"
          ? "Installe Flutter et Visual Studio côté Windows (voir docs/installation.md), puis relance."
          : `Il faut lancer juego sur un ordinateur ${what}.`;
      throw new ExportError("tool", `La version ${what} ne peut pas être construite sur cet ordinateur.`, needed);
    }
    const workDir = mkdtempSync(join(tmpdir(), "juego-export-"));
    let windowsDir: string | undefined;
    try {
      onStep("preparation");
      const clone = join(workDir, "jeu");
      await this.run("git", ["clone", "--quiet", project.sourceDir, clone], what);
      await this.run("git", ["-C", clone, "checkout", "--quiet", commit], what);
      let cwd = clone;
      if (method === "windows") {
        windowsDir = await this.windowsWorkDir(what);
        cwd = join(windowsDir, "jeu");
        cpSync(clone, cwd, { recursive: true });
      }
      onStep("compilation");
      const flutter = (args: string[]) =>
        method === "windows" ? this.run("cmd.exe", ["/d", "/c", "flutter.bat", ...args], what, cwd) : this.run(this.options.flutterCommand, args, what, cwd);
      if (!existsSync(join(cwd, target))) await flutter(["create", "--platforms", target, "--project-name", meta.dartPackage, "--org", "fr.juego", "--empty", "--no-pub", "."]);
      if (target === "android") labelAndroid(cwd, meta.name);
      await flutter(["pub", "get"]);
      await flutter(["build", target === "android" ? "apk" : target, "--release"]);
      onStep("archive");
      const archive = await this.pack(target, cwd, workDir, base, file, meta, guide, what);
      const destination = archivePath(project, iteration, file);
      mkdirSync(join(project.root, "exports", `v${iteration}`), { recursive: true });
      // Copie à côté puis renommage : une archive incomplète n'est jamais proposée.
      cpSync(archive, `${destination}.tmp`);
      renameSync(`${destination}.tmp`, destination);
      return file;
    } finally {
      // Un fichier encore tenu (antivirus, processus de compilation) ne doit ni faire
      // échouer un emballage réussi, ni masquer la cause d'un échec.
      for (const dir of [workDir, windowsDir]) {
        if (!dir) continue;
        try {
          rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
        } catch (error) {
          onStep("nettoyage", { reason: (error as Error).message });
        }
      }
    }
  }

  private async pack(
    target: ExportTarget,
    cwd: string,
    workDir: string,
    base: string,
    file: string,
    meta: { slug: string },
    guide: string,
    what: string,
  ): Promise<string> {
    const stage = join(workDir, "stage");
    const folder = join(stage, base);
    mkdirSync(folder, { recursive: true });
    const missing = () => new ExportError("unknown", `Le résultat de la construction pour ${what} est introuvable.`, "Relance la préparation.");
    if (target === "android") {
      const apk = join(cwd, "build", "app", "outputs", "flutter-apk", "app-release.apk");
      if (!existsSync(apk)) throw missing();
      cpSync(apk, join(folder, `${meta.slug}.apk`));
    } else {
      const bundle = releaseBundleDir(target).map((d) => join(cwd, d)).find((d) => existsSync(d));
      if (!bundle) throw missing();
      const copy = (from: string, to: string) => cpSync(from, to, { recursive: true, verbatimSymlinks: true });
      if (target === "macos") {
        // Le dossier de sortie contient aussi des produits de compilation : seule l'application part.
        const apps = readdirSync(bundle).filter((name) => name.endsWith(".app"));
        if (apps.length === 0) throw missing();
        for (const app of apps) copy(join(bundle, app), join(folder, "jeu", app));
      } else copy(bundle, join(folder, "jeu"));
    }
    writeFileSync(join(folder, "INSTALLATION.txt"), target === "windows" || target === "android" ? guide.replaceAll("\n", "\r\n") : guide);
    const archive = join(workDir, file);
    if (target === "linux") await this.run("tar", ["-czf", archive, "-C", stage, base], what);
    else if (target === "macos") await this.run("ditto", ["-c", "-k", "--keepParent", folder, archive], what);
    else zipDirectory(stage, base, archive);
    return archive;
  }

  private async windowsWorkDir(what: string): Promise<string> {
    // /u : sortie en UTF-16 ; la page de code par défaut abîmerait un nom d'utilisateur accentué.
    const local = (await this.run("cmd.exe", ["/u", "/d", "/c", "echo", "%LOCALAPPDATA%"], what, "/mnt/c", "utf16le")).trim();
    const temp = (await this.run("wslpath", ["-u", local], what)).trim();
    return mkdtempSync(join(temp, "Temp", "juego-export-"));
  }

  private async run(command: string, args: string[], what: string, cwd?: string, encoding?: "utf16le"): Promise<string> {
    let result;
    try {
      result = await this.runner.run(command, args, { cwd, timeoutMs: 45 * 60_000 });
    } catch {
      throw new ExportError("tool", `La commande « ${command} » est introuvable.`, `Installe « ${command} » ou corrige son chemin dans la configuration.`);
    }
    if (result.timedOut) throw new ExportError("unknown", `La préparation pour ${what} a pris trop de temps.`, "Relance la préparation.", result.stderr);
    if (result.exitCode !== 0) throw explain(keepHeadAndTail(`${result.stdout}\n${result.stderr}`.trim(), 500, 5000), what);
    return encoding ? result.stdoutBuffer.toString(encoding) : result.stdout;
  }
}

/** Le nom choisi par l'enfant devient le nom affiché sous l'icône. */
function labelAndroid(cwd: string, name: string): void {
  const path = join(cwd, "android", "app", "src", "main", "AndroidManifest.xml");
  if (!existsSync(path)) return;
  const label = name.replaceAll("'", "’").replace(/["\\<>&@?]/g, " ").trim();
  writeFileSync(path, readFileSync(path, "utf8").replace(/android:label="[^"]*"/, () => `android:label="${label}"`));
}
