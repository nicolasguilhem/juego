import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CommandRunner, runChecked } from "./runner.ts";

/**
 * Accès git de juego. Chaque commande désactive les hooks : un hook écrit
 * par l'agent dans un dépôt ne doit jamais s'exécuter sur la machine hôte.
 */
export class Git {
  private readonly emptyHooksDir: string;

  constructor(
    private readonly runner: CommandRunner,
    readonly repoDir: string,
  ) {
    this.emptyHooksDir = join(tmpdir(), "juego-hooks-vides");
    mkdirSync(this.emptyHooksDir, { recursive: true });
  }

  private baseArgs(): string[] {
    return [
      "-c",
      `core.hooksPath=${this.emptyHooksDir}`,
      "-c",
      "core.fsmonitor=false",
      "-c",
      "protocol.file.allow=always",
      "-c",
      "user.name=Juego",
      "-c",
      "user.email=juego@localhost",
      "-c",
      "commit.gpgsign=false",
      "-C",
      this.repoDir,
    ];
  }

  async git(args: string[], stdin?: string): Promise<string> {
    const result = await runChecked(this.runner, "git", [...this.baseArgs(), ...args], { stdin });
    return result.stdout;
  }

  async init(): Promise<void> {
    await this.git(["init", "-q", "-b", "main"]);
    await this.ignoreFileModes();
  }

  /**
   * Les droits des fichiers ne comptent pas dans un jeu : sans ce réglage, un
   * `chmod -R` sur le dossier des projets fait paraître tous les fichiers
   * modifiés et bloque la fusion des étapes.
   */
  async ignoreFileModes(): Promise<void> {
    await this.git(["config", "core.filemode", "false"]);
  }

  /** Fichiers suivis modifiés ou indexés, au format `git status --porcelain`. */
  async localChanges(): Promise<string> {
    return (await this.git(["status", "--porcelain", "--untracked-files=no"])).trimEnd();
  }

  /** Fichiers non suivis et non ignorés sous les dossiers donnés. */
  async untrackedFiles(dirs: string[]): Promise<string> {
    return (await this.git(["ls-files", "--others", "--exclude-standard", "--", ...dirs])).trimEnd();
  }

  async commitAll(message: string): Promise<string | undefined> {
    await this.git(["add", "-A"]);
    const status = await this.git(["status", "--porcelain"]);
    if (status.trim() === "") return undefined;
    await this.git(["commit", "-q", "-m", message]);
    return (await this.git(["rev-parse", "HEAD"])).trim();
  }

  async head(ref = "HEAD"): Promise<string> {
    return (await this.git(["rev-parse", ref])).trim();
  }

  async currentBranch(): Promise<string> {
    return (await this.git(["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  }

  /** Récupère une branche d'un remote dans une branche locale de quarantaine. */
  async fetchInto(remote: string, remoteRef: string, localBranch: string): Promise<void> {
    await this.git(["fetch", "-q", "--no-tags", remote, `+${remoteRef}:refs/heads/${localBranch}`]);
  }

  async addRemote(name: string, url: string): Promise<void> {
    const remotes = (await this.git(["remote"])).split("\n").map((r) => r.trim());
    if (remotes.includes(name)) await this.git(["remote", "set-url", name, url]);
    else await this.git(["remote", "add", name, url]);
  }

  async removeRemote(name: string): Promise<void> {
    const remotes = (await this.git(["remote"])).split("\n").map((r) => r.trim());
    if (remotes.includes(name)) await this.git(["remote", "remove", name]);
  }

  /** Liste des fichiers modifiés entre deux révisions, avec leur statut (A, M, D, R…). */
  async changedFiles(from: string, to: string): Promise<Array<{ status: string; path: string }>> {
    const out = await this.git(["diff", "--name-status", "--no-renames", `${from}..${to}`]);
    return out
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => {
        const [status, ...rest] = line.split("\t");
        return { status: status ?? "", path: rest.join("\t") };
      });
  }

  /** Vrai si `ancestor` est un ancêtre de `descendant` (fusion en avance rapide possible). */
  async isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    const result = await this.runner.run("git", [
      ...this.baseArgs(),
      "merge-base",
      "--is-ancestor",
      ancestor,
      descendant,
    ]);
    return result.exitCode === 0;
  }

  /** Crée un arbre de travail temporaire en lecture pour inspecter une révision. */
  async addWorktree(ref: string): Promise<string> {
    const dir = join(tmpdir(), `juego-inspection-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    await this.git(["worktree", "add", "-q", "--detach", dir, ref]);
    return dir;
  }

  async removeWorktree(dir: string): Promise<void> {
    await this.git(["worktree", "remove", "--force", dir]);
  }

  async fastForward(branch: string, to: string): Promise<void> {
    const current = await this.currentBranch();
    if (current === branch) await this.git(["merge", "-q", "--ff-only", to]);
    else await this.git(["branch", "-f", branch, to]);
  }

  async deleteBranch(branch: string): Promise<void> {
    await this.git(["branch", "-q", "-D", branch]);
  }

  async resetHard(ref: string): Promise<void> {
    await this.git(["reset", "-q", "--hard", ref]);
  }

  async tag(name: string): Promise<void> {
    await this.git(["tag", "-f", name]);
  }
}
