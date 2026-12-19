export interface FileCoverage {
  path: string;
  linesFound: number;
  linesHit: number;
  uncoveredLines: number[];
}

/** Analyse un fichier lcov.info produit par `flutter test --coverage`. */
export function parseLcov(text: string): FileCoverage[] {
  const files: FileCoverage[] = [];
  let current: FileCoverage | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("SF:")) {
      current = { path: normalizePath(line.slice(3)), linesFound: 0, linesHit: 0, uncoveredLines: [] };
    } else if (line.startsWith("DA:") && current) {
      const [lineNo, hits] = line.slice(3).split(",");
      current.linesFound += 1;
      if (Number(hits) > 0) current.linesHit += 1;
      else current.uncoveredLines.push(Number(lineNo));
    } else if (line === "end_of_record" && current) {
      files.push(current);
      current = undefined;
    }
  }
  return files;
}

function normalizePath(p: string): string {
  const unix = p.replace(/\\/g, "/");
  const index = unix.lastIndexOf("/lib/");
  return index >= 0 ? unix.slice(index + 1) : unix;
}

export interface CoverageVerdict {
  ok: boolean;
  percent: number;
  missing: Array<{ path: string; lines: number[] }>;
}

/**
 * Vérifie la couverture de lib/core. Les fichiers de lib/core absents du
 * rapport (jamais chargés par un test) comptent comme non couverts.
 */
export function coreCoverage(files: FileCoverage[], coreFiles: string[], target = 100): CoverageVerdict {
  const core = files.filter((f) => f.path.startsWith("lib/core/"));
  const reported = new Set(core.map((f) => f.path));
  const missing = core.filter((f) => f.uncoveredLines.length > 0).map((f) => ({ path: f.path, lines: f.uncoveredLines }));
  for (const file of coreFiles) if (!reported.has(file)) missing.push({ path: file, lines: [] });
  const found = core.reduce((n, f) => n + f.linesFound, 0);
  const hit = core.reduce((n, f) => n + f.linesHit, 0);
  const percent = found === 0 ? (coreFiles.length === 0 ? 100 : 0) : (hit / found) * 100;
  const unreported = coreFiles.some((f) => !reported.has(f));
  return { ok: percent >= target && !unreported && (target < 100 || missing.length === 0), percent, missing };
}

/**
 * Vrai si le source Dart contient du code exécutable. Un fichier qui ne déclare
 * que des `enum` (sans méthode) n'a aucune ligne instrumentée : `flutter test
 * --coverage` ne le liste pas dans lcov, ce qui ne veut pas dire qu'il n'est
 * jamais chargé.
 */
export function hasExecutableCode(source: string): boolean {
  const rest = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "")
    .replace(/^\s*(?:import|export|part|library)\b[^;]*;/gm, "")
    .replace(/\benum\s+\w+[^{}]*\{[^{}]*\}/g, "");
  return rest.trim().length > 0;
}
