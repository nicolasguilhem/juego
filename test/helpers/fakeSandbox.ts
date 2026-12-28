import { makeTempDir } from "./tmp.ts";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NodeCommandRunner, type CommandRunner, type RunOptions, type RunResult } from "../../src/process/runner.ts";

export interface AgentScenarioInput {
  dir: string;
  prompt: string;
  model: string;
  call: number;
}

export interface Scenario {
  /** Comportement de l'agent : modifie les fichiers du clone, renvoie des lignes NDJSON. */
  agent: (input: AgentScenarioInput) => string[] | void;
  /** Sortie du script de vérification pour un clone donné. */
  verify: (dir: string) => string;
}

function ok(stdout = ""): RunResult {
  return { exitCode: 0, stdout, stderr: "", stdoutBuffer: Buffer.from(stdout), timedOut: false };
}

/**
 * Simule `sbx` et `flutter create` ; délègue git au vrai binaire. Le mode clone
 * est reproduit fidèlement : un clone par sandbox et un remote « sandbox-<nom> »
 * ajouté au dépôt source.
 */
export class FakeSandboxRunner implements CommandRunner {
  readonly real = new NodeCommandRunner();
  readonly sandboxes = new Map<string, { dir: string; source: string; home: Map<string, string> }>();
  readonly commands: string[][] = [];
  readonly removed: string[] = [];
  private agentCalls = 0;
  /** Destinations ouvertes par la politique, comme le fait le kit de l'agent. */
  kitHosts = ["openrouter.ai:443", "github.com:443", "*.opencode.ai:443"];

  private addedHosts: string[] = [];
  /** Remplace la sortie de `policy ls`, pour simuler un format inattendu. */
  policyOutput?: string;
  /** Secrets tels que `sbx secret ls` les rend. */
  secrets: Array<{ scope: string; targets: string[]; env: string; placeholder: string }> = [];

  constructor(private readonly scenario: Scenario) {}

  async run(command: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
    if (command === "git") return this.real.run(command, args, options);
    this.commands.push([command, ...args]);
    if (command === "flutter" && args[0] === "create") {
      const dir = args.at(-1)!;
      const platform = args[args.indexOf("--platforms") + 1]!;
      mkdirSync(join(dir, platform), { recursive: true });
      writeFileSync(join(dir, platform, "CMakeLists.txt"), "# plateforme\n");
      mkdirSync(join(dir, "test"), { recursive: true });
      writeFileSync(join(dir, "test", "widget_test.dart"), "// supprimé par juego\n");
      writeFileSync(join(dir, "README.md"), "# jeu\n");
      return ok();
    }
    if (command !== "sbx") throw new Error(`Commande inattendue : ${command}`);

    const [sub] = args;
    if (sub === "secret" && args[1] === "ls") return ok(JSON.stringify({ secrets: [], custom_secrets: this.secrets }));
    if (sub === "secret") return ok();
    if (sub === "create") {
      const name = args[args.indexOf("--name") + 1]!;
      const source = args.at(-1)!;
      const dir = makeTempDir(`fake-${name}-`);
      await this.real.run("git", ["clone", "-q", source, dir]);
      await this.real.run("git", ["-C", source, "remote", "add", `sandbox-${name}`, dir]);
      this.sandboxes.set(name, { dir, source, home: new Map() });
      return ok();
    }
    if (sub === "rm") {
      this.removed.push(args.at(-1)!);
      return ok();
    }
    if (sub === "policy" && args[1] === "log") return ok(JSON.stringify({ allowed: [], blocked: [] }));
    if (sub === "policy" && args[1] === "allow") {
      this.addedHosts.push(...args.at(-1)!.split(","));
      return ok();
    }
    if (sub === "policy" && args[1] === "deny") return ok();
    if (sub === "policy" && args[1] === "ls") {
      const rule = (resources: string[]) => ({ resource_type: "network", decision: "allow", resources });
      return ok(this.policyOutput ?? JSON.stringify({ rules: [rule(this.kitHosts), rule(this.addedHosts)] }));
    }
    if (sub === "exec") {
      const name = args[2]!;
      const box = this.sandboxes.get(name);
      if (!box) throw new Error(`Sandbox inconnue : ${name}`);
      const inner = args.slice(args.indexOf("--") + 1);
      if (inner[0] === "sh") {
        box.home.set(inner[4]!, String(options.stdin ?? ""));
        return ok();
      }
      if (inner.includes("opencode")) {
        const prompt = inner.at(-1)!;
        const model = inner[inner.indexOf("-m") + 1]!;
        const lines = this.scenario.agent({ dir: box.dir, prompt, model, call: ++this.agentCalls }) ?? [];
        for (const line of lines) options.onStdoutLine?.(line);
        return ok(lines.join("\n"));
      }
      if (inner[0] === "bash") {
        const script = inner[2]!;
        if (script.includes("# juego-restore")) {
          const r = await this.real.run("bash", ["-c", script], { cwd: box.dir });
          return ok(r.stdout);
        }
        if (script.includes("# juego-draft")) return this.real.run("bash", ["-c", script], { cwd: box.dir, stdin: options.stdin });
        if (script.includes("git add -A")) {
          await this.real.run("git", ["-C", box.dir, "add", "-A"]);
          await this.real.run("git", ["-C", box.dir, "-c", "user.name=a", "-c", "user.email=a@a", "commit", "-q", "-m", "agent"]);
          return ok();
        }
        if (script.includes("@@PUB")) return ok(this.scenario.verify(box.dir));
      }
    }
    throw new Error(`sbx ${args.join(" ")} non simulé`);
  }
}

export function verifyOutput(opts: { pub?: number; analyze?: number; test?: number; lcov?: string; testLog?: string }): string {
  return [
    `@@PUB=${opts.pub ?? 0}`,
    `@@ANALYZE=${opts.analyze ?? 0}`,
    `@@TEST=${opts.test ?? 0}`,
    "@@PUB_LOG",
    "",
    "@@ANALYZE_LOG",
    "No issues found!",
    "@@TEST_LOG",
    opts.testLog ?? "All tests passed!",
    "@@LCOV",
    opts.lcov ?? "",
    "@@END",
  ].join("\n");
}

export function copyFixture(from: string, to: string): void {
  cpSync(from, to, { recursive: true });
}
