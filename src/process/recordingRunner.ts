import type { CommandRunner, RunOptions, RunResult } from "./runner.ts";

export interface ProcessRecord {
  kind: "process";
  command: string;
  args: string[];
  exitCode?: number;
  timedOut?: boolean;
  durationMs: number;
  /** Fin de la sortie d'erreur, seulement en cas d'échec. */
  stderrTail?: string;
  /** Fin de la sortie standard, seulement en cas d'échec. */
  stdoutTail?: string;
  /** Message de l'exception quand le processus n'a pas pu démarrer. */
  error?: string;
}

const MAX_ARG = 300;
const TAIL = 2000;

function tail(text: string, size: number): string | undefined {
  const t = text.trim();
  if (t === "") return undefined;
  return t.length <= size ? t : `…${t.slice(-size)}`;
}

/**
 * Enveloppe de CommandRunner qui consigne chaque processus lancé (commande,
 * arguments tronqués, code, durée, fin des sorties en cas d'échec) vers un
 * « puits » activé pour la durée d'une tâche. L'entrée standard n'est jamais
 * consignée : c'est par elle que passent les secrets.
 */
export class RecordingRunner implements CommandRunner {
  private sink: ((record: ProcessRecord) => void) | null = null;

  constructor(private readonly inner: CommandRunner) {}

  /** Active (ou coupe, avec null) la consignation ; renvoie le puits précédent. */
  setSink(sink: ((record: ProcessRecord) => void) | null): void {
    this.sink = sink;
  }

  async run(command: string, args: string[], options?: RunOptions): Promise<RunResult> {
    const startedAt = performance.now();
    const base = { kind: "process" as const, command, args: args.map((a) => (a.length > MAX_ARG ? `${a.slice(0, MAX_ARG)}…` : a)) };
    try {
      const result = await this.inner.run(command, args, options);
      const failed = result.exitCode !== 0 || result.timedOut;
      this.sink?.({
        ...base,
        exitCode: result.exitCode,
        timedOut: result.timedOut || undefined,
        durationMs: Math.round(performance.now() - startedAt),
        stderrTail: failed ? tail(result.stderr, TAIL) : undefined,
        stdoutTail: failed ? tail(result.stdout, 500) : undefined,
      });
      return result;
    } catch (error) {
      this.sink?.({ ...base, durationMs: Math.round(performance.now() - startedAt), error: (error as Error).message });
      throw error;
    }
  }
}
