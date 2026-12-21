import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const created: string[] = [];
let hooked = false;

function cleanup(): void {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
}

/**
 * Crée un dossier temporaire supprimé à la fin du processus de test (chaque
 * fichier de test s'exécute dans son propre processus avec `node:test`).
 */
export function makeTempDir(prefix: string): string {
  if (!hooked) {
    hooked = true;
    process.on("exit", cleanup);
  }
  const dir = mkdtempSync(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}
