import type { CommandRunner } from "../process/runner.ts";

/** Ouvre une adresse locale dans le navigateur par défaut. Un échec n'est jamais bloquant. */
export async function openBrowser(runner: CommandRunner, url: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  const [command, args]: [string, string[]] =
    platform === "darwin" ? ["open", [url]] : platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  try {
    const result = await runner.run(command, args, { timeoutMs: 10_000 });
    return result.exitCode === 0;
  } catch {
    return false;
  }
}
