import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CommandError, type CommandRunner, type RunOptions, type RunResult, runChecked } from "../process/runner.ts";

export interface SbxOptions {
  command: string;
  /** Kit Flutter ajouté à chaque sandbox (SDK figé + cache pub pré-rempli). */
  flutterKit: string;
  agentWorkload: string;
  verifyWorkload: string;
  /** Journal du démon sbx, lu pour expliquer un échec de création (par défaut : emplacement Linux standard). */
  daemonLogPath?: string;
}

interface PolicyRule {
  resource_type?: string;
  decision?: string;
  resources?: string[];
}

/** « *.exemple.com:443 » couvre « api.exemple.com:443 » ; un motif sans port couvre tous les ports. */
function covers(pattern: string, hostAndPort: string): boolean {
  const [host = "", port] = pattern.split(":");
  const [targetHost = "", targetPort] = hostAndPort.split(":");
  if (port && port !== targetPort) return false;
  if (!host.includes("*")) return host === targetHost;
  const escaped = host.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  const regex = escaped.replace(/\*\*/g, "\u0000").replace(/\*/g, "[^.]+").replace(/\u0000/g, ".*");
  return new RegExp(`^${regex}$`).test(targetHost);
}

export interface PolicyLog {
  allowed: Array<Record<string, unknown>>;
  blocked: Array<Record<string, unknown>>;
}

/**
 * Pilote du CLI `sbx` (Docker Sandboxes). Toutes les commandes passent par un
 * CommandRunner injecté pour être testées sans microVM.
 *
 * Choix de sécurité :
 * - mode clone (`--clone`) plutôt que montage du dossier : l'agent ne touche
 *   jamais aux fichiers de l'hôte, juego récupère des commits par `git fetch` ;
 * - magasin de skills partagé désactivé (`--skills=off`) ;
 * - sandbox jetable : supprimée à la fin de chaque itération.
 */
export class Sbx {
  constructor(
    private readonly runner: CommandRunner,
    private readonly options: SbxOptions,
  ) {}

  private run(args: string[], opts?: RunOptions): Promise<RunResult> {
    return this.runner.run(this.options.command, args, opts);
  }

  private checked(args: string[], opts?: RunOptions): Promise<RunResult> {
    return runChecked(this.runner, this.options.command, args, opts);
  }

  async version(): Promise<string> {
    const result = await this.checked(["version"]);
    const match = /(\d+\.\d+\.\d+)/.exec(result.stdout);
    return match?.[1] ?? result.stdout.trim();
  }

  /** Diagnostic d'installation (virtualisation, daemon…), lu par identifiants stables. */
  async diagnose(): Promise<Array<{ id: string; status: string; message?: string }>> {
    const result = await this.run(["diagnose", "--format", "json"]);
    try {
      const data = JSON.parse(result.stdout) as { checks?: Array<{ id: string; status: string; message?: string }> };
      return data.checks ?? [];
    } catch {
      return [{ id: "diagnose", status: "error", message: result.stderr.trim() || "sortie illisible" }];
    }
  }

  /**
   * Enregistre une clé API comme secret personnalisé : la sandbox ne voit
   * qu'une valeur factice, remplacée par le proxy de l'hôte uniquement sur
   * les requêtes vers `host`.
   */
  async setCustomSecret(host: string, envName: string, value: string): Promise<void> {
    await this.checked(["secret", "set-custom", "--host", host, "--env", envName, "--value-stdin"], { stdin: value });
  }

  /** Autorise une destination réseau (tout le reste reste bloqué par défaut). */
  async allowNetwork(hostAndPort: string): Promise<void> {
    await this.checked(["policy", "allow", "network", hostAndPort]);
  }

  async policyLog(): Promise<PolicyLog> {
    const result = await this.run(["policy", "log", "--format", "json"]);
    try {
      const data = JSON.parse(result.stdout) as Partial<PolicyLog>;
      return { allowed: data.allowed ?? [], blocked: data.blocked ?? [] };
    } catch {
      return { allowed: [], blocked: [] };
    }
  }

  /** Nom du remote git que sbx ajoute au dépôt source en mode clone. */
  remoteName(sandboxName: string): string {
    return `sandbox-${sandboxName}`;
  }

  async createAgentSandbox(name: string, repoDir: string, allowedHosts: string[]): Promise<void> {
    await this.create(name, this.options.agentWorkload, repoDir, []);
    await this.restrictNetwork(name, allowedHosts);
  }

  /**
   * Le kit de l'agent ouvre de lui-même de nombreux sites (GitHub, OpenRouter…),
   * même sous une politique globale « deny-all ». On autorise les destinations
   * utiles à cette sandbox, puis on refuse toutes les autres autorisations : un
   * refus l'emporte toujours. Un motif qui couvre une destination utile (dont
   * « ** ») n'est pas refusé, sinon l'agent perdrait son fournisseur.
   */
  private async restrictNetwork(name: string, allowedHosts: string[]): Promise<void> {
    await this.checked(["policy", "allow", "network", "--sandbox", name, allowedHosts.join(",")]);
    const result = await this.checked(["policy", "ls", name, "--json"]);
    let rules: PolicyRule[] | undefined;
    try {
      rules = (JSON.parse(result.stdout) as { rules?: PolicyRule[] }).rules;
    } catch {
      rules = undefined;
    }
    if (!rules) throw new Error("Politique réseau de la sandbox illisible : la fabrication ne continue pas sans pouvoir la restreindre.");
    const denied = new Set(
      rules
        .filter((r) => r.resource_type === "network" && r.decision === "allow")
        .flatMap((r) => r.resources ?? [])
        .filter((resource) => !allowedHosts.some((host) => covers(resource, host))),
    );
    if (denied.size > 0) await this.checked(["policy", "deny", "network", "--sandbox", name, [...denied].join(",")]);
  }

  /**
   * La vérification n'a besoin d'aucun réseau : `--deny-network '**'` refuse tout
   * le trafic sortant de cette sandbox, quelle que soit la politique globale
   * (un refus local l'emporte toujours sur une autorisation globale).
   */
  async createVerifySandbox(name: string, repoDir: string): Promise<void> {
    await this.create(name, this.options.verifyWorkload, repoDir, ["--deny-network", "**"]);
  }

  private async create(name: string, workload: string, repoDir: string, extraFlags: string[]): Promise<void> {
    try {
      await this.checked(
        ["create", "--name", name, "--clone", "--skills=off", "--no-progress", ...extraFlags, "--kit", this.options.flutterKit, workload, repoDir],
        { timeoutMs: 15 * 60_000 },
      );
    } catch (error) {
      // sbx n'affiche que « failed to run sandbox container » ; la cause réelle est dans le journal du démon.
      const cause = error instanceof CommandError ? this.daemonFailure(name) : undefined;
      if (cause && error instanceof Error) error.message += `\nCause relevée dans le journal du démon sbx : ${cause}`;
      throw error;
    }
  }

  /** Dernière erreur « create sandbox failed » du démon pour cette sandbox, si le journal est lisible. */
  private daemonFailure(name: string): string | undefined {
    try {
      const path = this.options.daemonLogPath ?? join(homedir(), ".local", "state", "sandboxes", "sandboxes", "sandboxd", "daemon.log");
      if (!existsSync(path)) return undefined;
      // Seule la fin du journal compte : on ne lit que les derniers 512 Kio.
      const size = statSync(path).size;
      const length = Math.min(size, 512 * 1024);
      const fd = openSync(path, "r");
      let text: string;
      try {
        const buffer = Buffer.alloc(length);
        readSync(fd, buffer, 0, length, size - length);
        text = buffer.toString("utf8");
      } finally {
        closeSync(fd);
      }
      const lines = text.split("\n");
      for (let i = lines.length - 1; i >= 0 && i > lines.length - 2000; i--) {
        const line = lines[i] ?? "";
        if (!line.includes("create sandbox failed") || !line.includes(`"runtime":"${name}"`)) continue;
        try {
          const message = (JSON.parse(line) as { error?: string }).error ?? "";
          return message.replace(/[^\P{C}\n]+/gu, " ").slice(0, 1500);
        } catch {
          // Ligne tronquée ou mal formée : on continue vers une ligne plus ancienne.
        }
      }
    } catch {
      // Le journal du démon est un bonus de diagnostic.
    }
    return undefined;
  }

  /** Exécute une commande dans la sandbox (`sbx exec <nom> -- …`). */
  exec(name: string, command: string[], opts: RunOptions = {}): Promise<RunResult> {
    return this.run(["exec", "--no-progress", name, "--", ...command], opts);
  }

  /** Exécute un script bash de connexion (PATH du kit chargé), depuis la racine du dépôt cloné. */
  bash(name: string, script: string, opts: RunOptions = {}): Promise<RunResult> {
    const prelude = 'cd "$(git rev-parse --show-toplevel 2>/dev/null || pwd)" && ';
    return this.exec(name, ["bash", "-lc", prelude + script], opts);
  }

  /** Écrit un fichier sous le répertoire personnel de l'utilisateur de la sandbox. */
  async writeHomeFile(name: string, relativePath: string, content: string): Promise<void> {
    if (relativePath.includes("..") || relativePath.startsWith("/")) throw new Error(`Chemin refusé : ${relativePath}`);
    const result = await this.exec(
      name,
      ["sh", "-c", 'p="$HOME/$1"; mkdir -p "$(dirname "$p")" && cat > "$p"', "sh", relativePath],
      { stdin: content },
    );
    if (result.exitCode !== 0) throw new Error(`Écriture impossible dans la sandbox (${relativePath}) : ${result.stderr}`);
  }

  async remove(name: string): Promise<void> {
    await this.run(["rm", "--force", name]);
  }
}
