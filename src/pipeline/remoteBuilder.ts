import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type CommandRunner, type RunOptions, keepHeadAndTail } from "../process/runner.ts";
import { ExportError, explain } from "./exportError.ts";
import { type ExportTarget, TARGET_LABELS } from "./exportTargets.ts";

export interface GithubSettings {
  repo: string;
  token: string;
}

export type RemoteTarget = Exclude<ExportTarget, "android">;

const RUNNERS: Record<RemoteTarget, string> = { linux: "ubuntu-latest", windows: "windows-latest", macos: "macos-latest" };

const PACKAGING: Record<RemoteTarget, (base: string, archive: string) => string[]> = {
  linux: (base, archive) => [`cp -R build/linux/x64/release/bundle "stage/${base}/jeu"`, `tar -czf "out/${archive}" -C stage "${base}"`],
  windows: (base, archive) => [`cp -R build/windows/x64/runner/Release "stage/${base}/jeu"`, `(cd stage && 7z a -tzip "../out/${archive}" "${base}")`],
  macos: (base, archive) => [
    `mkdir "stage/${base}/jeu"`,
    `for app in build/macos/Build/Products/Release/*.app; do ditto "$app" "stage/${base}/jeu/$(basename "$app")"; done`,
    `ditto -c -k --keepParent "stage/${base}" "out/${archive}"`,
  ],
};

export function exportWorkflow(input: { target: RemoteTarget; dartPackage: string; flutterVersion: string; base: string; archive: string }): string {
  const { target, dartPackage, flutterVersion, base, archive } = input;
  const script = (lines: string[]) => ["      - shell: bash", "        run: |", ...lines.map((l) => `          ${l}`)];
  return [
    "name: juego-export",
    "on:",
    "  push:",
    "    branches: ['juego/**']",
    "permissions:",
    "  contents: read",
    "jobs:",
    "  build:",
    `    runs-on: ${RUNNERS[target]}`,
    "    timeout-minutes: 40",
    "    steps:",
    "      - uses: actions/checkout@v7",
    ...script([
      `git clone --quiet --depth 1 --branch "${flutterVersion}" https://github.com/flutter/flutter.git "$RUNNER_TEMP/flutter"`,
      `echo "$RUNNER_TEMP/flutter/bin" >> "$GITHUB_PATH"`,
      ...(target === "linux" ? ["sudo apt-get update", "sudo apt-get install -y clang cmake ninja-build pkg-config libgtk-3-dev"] : []),
    ]),
    ...script([
      `flutter create --platforms ${target} --project-name ${dartPackage} --org fr.juego --empty --no-pub .`,
      "flutter pub get",
      `flutter build ${target} --release`,
      `mkdir -p "stage/${base}" out`,
      `cp INSTALLATION.txt "stage/${base}/"`,
      ...PACKAGING[target](base, archive),
    ]),
    "      - uses: actions/upload-artifact@v7",
    "        with:",
    "          name: jeu",
    `          path: out/${archive}`,
    "          retention-days: 1",
    "          if-no-files-found: error",
    "",
  ].join("\n");
}

/**
 * Construit le jeu sur une machine GitHub Actions : la révision validée part
 * seule (sans historique) sur une branche temporaire d'un dépôt privé, qui est
 * supprimée à la fin. Le jeton ne passe que par l'environnement des processus.
 */
export class RemoteBuilder {
  constructor(
    private readonly runner: CommandRunner,
    private readonly github: GithubSettings,
    private readonly pollMs = 10_000,
    private readonly timeoutMs = 45 * 60_000,
  ) {}

  /** `dir` est un clone temporaire du jeu à la révision voulue ; renvoie le chemin de l'archive. */
  async build(input: {
    dir: string;
    workDir: string;
    target: RemoteTarget;
    slug: string;
    dartPackage: string;
    flutterVersion: string;
    archive: string;
    guide: string;
    onStep: (step: "envoi" | "compilation" | "recuperation") => void;
  }): Promise<string> {
    const { dir, workDir, target, archive } = input;
    const what = TARGET_LABELS[target];
    const env = { GH_TOKEN: this.github.token, GIT_TERMINAL_PROMPT: "0" };
    const run = async (command: string, args: string[], options: RunOptions = {}) => {
      let result;
      try {
        result = await this.runner.run(command, args, { cwd: dir, timeoutMs: 10 * 60_000, ...options, env });
      } catch {
        throw new ExportError("tool", `La commande « ${command} » est introuvable.`, `Installe « ${command} » sur cet ordinateur.`);
      }
      if (result.exitCode !== 0) throw explain(keepHeadAndTail(`${result.stderr}\n${result.stdout}`.trim(), 500, 5000), what);
      return result.stdout;
    };

    const view = JSON.parse(await run("gh", ["repo", "view", this.github.repo, "--json", "isPrivate"])) as { isPrivate: boolean };
    if (!view.isPrivate) throw new ExportError("config", "Le dépôt GitHub configuré est public : le code du jeu y serait visible de tous.", "Choisis un dépôt privé dans la configuration.");

    const base = archive.replace(/\.(zip|tar\.gz)$/, "");
    mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
    for (const file of readdirSync(join(dir, ".github", "workflows"))) rmSync(join(dir, ".github", "workflows", file), { recursive: true });
    writeFileSync(join(dir, ".github", "workflows", "juego-export.yml"), exportWorkflow({ ...input, base }));
    writeFileSync(join(dir, "INSTALLATION.txt"), input.guide);

    const branch = `juego/${input.slug}-${target}-${Date.now().toString(36)}`;
    const identity = ["-c", "user.name=juego", "-c", "user.email=juego@localhost", "-c", "commit.gpgsign=false"];
    await run("git", ["checkout", "--quiet", "--orphan", branch]);
    await run("git", ["add", "--all"]);
    await run("git", [...identity, "commit", "--quiet", "-m", "Emballage du jeu"]);

    const remote = `https://github.com/${this.github.repo}.git`;
    const auth = ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"];
    input.onStep("envoi");
    await run("git", [...auth, "push", "--quiet", remote, branch]);
    let runId: number | undefined;
    let finished = false;
    try {
      input.onStep("compilation");
      const deadline = Date.now() + this.timeoutMs;
      for (;;) {
        const list = JSON.parse(
          await run("gh", ["run", "list", "--repo", this.github.repo, "--branch", branch, "--limit", "1", "--json", "databaseId,status,conclusion"]),
        ) as Array<{ databaseId: number; status: string; conclusion: string }>;
        const current = list[0];
        runId = current?.databaseId;
        if (current?.status === "completed") {
          finished = true;
          if (current.conclusion !== "success") {
            const log = await run("gh", ["run", "view", String(runId), "--repo", this.github.repo, "--log-failed"]).catch((e: ExportError) => e.technical);
            throw explain(keepHeadAndTail(log, 0, 6000), what);
          }
          break;
        }
        if (Date.now() > deadline)
          throw new ExportError("unknown", "GitHub n'a pas terminé la construction à temps.", "Vérifie que les Actions sont activées sur le dépôt et qu'il reste des minutes, puis relance.");
        await new Promise((done) => setTimeout(done, this.pollMs));
      }
      input.onStep("recuperation");
      const downloads = join(workDir, "distant");
      await run("gh", ["run", "download", String(runId), "--repo", this.github.repo, "--name", "jeu", "--dir", downloads]);
      const file = join(downloads, archive);
      if (!existsSync(file)) throw new ExportError("unknown", "GitHub n'a pas renvoyé l'archive attendue.", "Relance la préparation.");
      return file;
    } finally {
      // Nettoyage au mieux : un échec ici ne doit pas masquer le résultat.
      if (runId !== undefined && !finished) await run("gh", ["run", "cancel", String(runId), "--repo", this.github.repo]).catch(() => undefined);
      await run("git", [...auth, "push", "--quiet", remote, "--delete", branch]).catch(() => undefined);
    }
  }
}
