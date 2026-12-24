import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CoverageVerdict, coreCoverage, parseLcov } from "../checks/coverage.ts";
import type { Git } from "../process/git.ts";
import type { Sbx } from "../sandbox/sbx.ts";
import type { StepCriteria } from "./plan.ts";

export interface VerifyResult {
  ok: boolean;
  pubOk: boolean;
  analyzeOk: boolean;
  testsOk: boolean;
  coverage?: CoverageVerdict;
  /** Tout le reste a réussi : le travail est bon, il ne manque que des tests. */
  coverageOnly?: boolean;
  /** Raisons d'échec, renvoyées telles quelles à l'agent pour la tentative suivante. */
  failures: string[];
  analyzeLog: string;
  testLog: string;
}

/** Script exécuté dans la sandbox de vérification. Les marqueurs @@ délimitent les sections. */
export const VERIFY_SCRIPT = [
  "flutter pub get --offline > /tmp/juego-pub.log 2>&1; echo \"@@PUB=$?\"",
  "flutter analyze --no-pub > /tmp/juego-analyze.log 2>&1; echo \"@@ANALYZE=$?\"",
  "flutter test --no-pub --coverage > /tmp/juego-test.log 2>&1; echo \"@@TEST=$?\"",
  "echo @@PUB_LOG; tail -c 3000 /tmp/juego-pub.log",
  "echo @@ANALYZE_LOG; tail -c 6000 /tmp/juego-analyze.log",
  "echo @@TEST_LOG; tail -c 8000 /tmp/juego-test.log",
  "echo @@LCOV; cat coverage/lcov.info 2>/dev/null",
  "echo @@END",
].join("; ");

export function parseVerifyOutput(stdout: string): {
  pub: number;
  analyze: number;
  test: number;
  pubLog: string;
  analyzeLog: string;
  testLog: string;
  lcov: string;
} {
  const code = (name: string) => {
    const m = new RegExp(`@@${name}=(\\d+)`).exec(stdout);
    return m ? Number(m[1]) : -1;
  };
  const section = (start: string, end: string) => {
    const i = stdout.indexOf(`@@${start}\n`);
    if (i < 0) return "";
    const from = i + start.length + 3;
    const j = stdout.indexOf(`@@${end}`, from);
    return stdout.slice(from, j < 0 ? undefined : j).trim();
  };
  return {
    pub: code("PUB"),
    analyze: code("ANALYZE"),
    test: code("TEST"),
    pubLog: section("PUB_LOG", "ANALYZE_LOG"),
    analyzeLog: section("ANALYZE_LOG", "TEST_LOG"),
    testLog: section("TEST_LOG", "LCOV"),
    lcov: section("LCOV", "END"),
  };
}

/** Évalue les sorties de vérification par rapport aux critères de l'étape. */
export function evaluate(parsed: ReturnType<typeof parseVerifyOutput>, criteria: StepCriteria, coreFiles: string[]): VerifyResult {
  const failures: string[] = [];
  const pubOk = parsed.pub === 0;
  const analyzeOk = parsed.analyze === 0;
  const testsOk = parsed.test === 0;
  if (!pubOk) failures.push(`flutter pub get --offline a échoué :\n${parsed.pubLog}`);
  if (criteria.analyze && !analyzeOk) failures.push(`flutter analyze signale des problèmes :\n${parsed.analyzeLog}`);
  if (criteria.tests === "pass" && !testsOk) failures.push(`Des tests échouent :\n${parsed.testLog}`);
  let coverage: CoverageVerdict | undefined;
  if (criteria.coreCoverage !== undefined) {
    coverage = coreCoverage(parseLcov(parsed.lcov), coreFiles, criteria.coreCoverage);
    if (!coverage.ok) {
      const missing = coverage.missing.map((m) => `${m.path}${m.lines.length ? ` (lignes ${m.lines.slice(0, 15).join(", ")})` : " (jamais chargé par un test)"}`);
      failures.push(`Couverture de lib/core insuffisante : ${coverage.percent.toFixed(1)} % (objectif ${criteria.coreCoverage} %).\n${missing.join("\n")}`);
    }
  }
  return {
    ok: failures.length === 0,
    pubOk,
    analyzeOk,
    testsOk,
    coverage,
    coverageOnly: pubOk && analyzeOk && testsOk && coverage?.ok === false,
    failures,
    analyzeLog: parsed.analyzeLog,
    testLog: parsed.testLog,
  };
}

export interface Verifier {
  verify(ref: string, criteria: StepCriteria, coreFiles: string[], sandboxName: string): Promise<VerifyResult>;
}

/**
 * Vérifie une révision dans une sandbox NEUVE : l'agent a eu les droits sudo
 * dans la sienne et aurait pu y altérer l'outillage. Celle-ci n'a ni LLM ni
 * réseau, et part d'un clone temporaire de la révision en quarantaine.
 */
export class SandboxVerifier implements Verifier {
  constructor(
    private readonly sbx: Sbx,
    private readonly sourceGit: Git,
    private readonly timeoutMs: number,
  ) {}

  async verify(ref: string, criteria: StepCriteria, coreFiles: string[], sandboxName: string): Promise<VerifyResult> {
    const cloneDir = mkdtempSync(join(tmpdir(), "juego-verif-"));
    try {
      await this.sourceGit.git(["clone", "-q", "--no-hardlinks", "--branch", ref, ".", cloneDir]);
      await this.sbx.createVerifySandbox(sandboxName, cloneDir);
      const result = await this.sbx.bash(sandboxName, VERIFY_SCRIPT, { timeoutMs: this.timeoutMs });
      if (result.timedOut) {
        return { ok: false, pubOk: false, analyzeOk: false, testsOk: false, failures: ["La vérification a dépassé le temps maximal (boucle infinie dans un test ?)."], analyzeLog: "", testLog: "" };
      }
      return evaluate(parseVerifyOutput(result.stdout), criteria, coreFiles);
    } finally {
      await this.sbx.remove(sandboxName).catch(() => undefined);
      rmSync(cloneDir, { recursive: true, force: true });
    }
  }
}
