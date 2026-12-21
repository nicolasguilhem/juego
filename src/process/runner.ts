import { spawn } from "node:child_process";

export interface RunOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  /** Données envoyées sur l'entrée standard. */
  stdin?: string | Buffer;
  /** Délai maximal en millisecondes ; le processus est tué au-delà. */
  timeoutMs?: number;
  /** Appelé pour chaque ligne de sortie standard (flux d'événements). */
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
  /** Signal d'annulation (bouton « Arrêter » de l'espace parent). */
  signal?: AbortSignal;
}

export interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** Sortie standard brute, pour les flux binaires (archives). */
  stdoutBuffer: Buffer;
  timedOut: boolean;
}

/** Abstraction de toute exécution de processus : git, sbx, flutter. */
export interface CommandRunner {
  run(command: string, args: string[], options?: RunOptions): Promise<RunResult>;
}

export class NodeCommandRunner implements CommandRunner {
  run(command: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        cwd: options.cwd,
        env: { ...process.env, ...options.env },
        stdio: ["pipe", "pipe", "pipe"],
        signal: options.signal,
        shell: false,
      });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let timedOut = false;
      const timer =
        options.timeoutMs !== undefined
          ? setTimeout(() => {
              timedOut = true;
              child.kill("SIGTERM");
            }, options.timeoutMs)
          : undefined;

      lineSplitter(child.stdout, (chunk) => out.push(chunk), options.onStdoutLine);
      lineSplitter(child.stderr, (chunk) => err.push(chunk), options.onStderrLine);

      child.on("error", (error) => {
        if (timer) clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code) => {
        if (timer) clearTimeout(timer);
        const stdoutBuffer = Buffer.concat(out);
        resolve({
          exitCode: code ?? (timedOut ? 124 : 1),
          stdout: stdoutBuffer.toString("utf8"),
          stderr: Buffer.concat(err).toString("utf8"),
          stdoutBuffer,
          timedOut,
        });
      });
      if (options.stdin !== undefined) child.stdin.end(options.stdin);
      else child.stdin.end();
    });
  }
}

function lineSplitter(
  stream: NodeJS.ReadableStream,
  collect: (chunk: Buffer) => void,
  onLine?: (line: string) => void,
): void {
  let pending = "";
  stream.on("data", (chunk: Buffer) => {
    collect(chunk);
    if (!onLine) return;
    pending += chunk.toString("utf8");
    let index = pending.indexOf("\n");
    while (index >= 0) {
      onLine(pending.slice(0, index).replace(/\r$/, ""));
      pending = pending.slice(index + 1);
      index = pending.indexOf("\n");
    }
  });
  stream.on("end", () => {
    if (onLine && pending.length > 0) onLine(pending);
  });
}

export class CommandError extends Error {
  constructor(
    readonly command: string,
    readonly result: RunResult,
  ) {
    super(`${command} a échoué (code ${result.exitCode}) : ${keepHeadAndTail(result.stderr.trim(), 500, 3500)}`);
  }
}

/** Garde le début et surtout la fin : la vraie cause d'un échec est presque toujours à la fin. */
export function keepHeadAndTail(text: string, head: number, tail: number): string {
  if (text.length <= head + tail) return text;
  return `${text.slice(0, head)} […] ${text.slice(-tail)}`;
}

/** Exécute et lève une erreur si le code de sortie n'est pas nul. */
export async function runChecked(
  runner: CommandRunner,
  command: string,
  args: string[],
  options?: RunOptions,
): Promise<RunResult> {
  const result = await runner.run(command, args, options);
  if (result.exitCode !== 0) throw new CommandError(`${command} ${args.join(" ")}`, result);
  return result;
}
