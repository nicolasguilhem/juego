import { existsSync, readFileSync } from "node:fs";
import { agentAllowedHosts, unreachableModelError } from "../agent/opencode.ts";
import { join, relative, sep } from "node:path";
import type { AgentEvent, CodingAgent } from "../agent/opencode.ts";
import { hasExecutableCode } from "../checks/coverage.ts";
import { listFiles, runStaticChecks } from "../checks/staticChecks.ts";
import type { FactoryConfig, Tier } from "../config.ts";
import { type Guardian, GuardianUnavailableError } from "../guardrails/guardian.ts";
import { CHECK_MESSAGES, type ProgressBus, kidMessageForAgentEvent } from "../progress/events.ts";
import { CommandError } from "../process/runner.ts";
import type { Sbx } from "../sandbox/sbx.ts";
import { type Project, sha256 } from "../storage/projectStore.ts";
import { PointLedger } from "./ledger.ts";
import { type PlanStep, buildAgentsMd } from "./plan.ts";
import { type Ambiguity, REPEATED_PREFIX, reviewFeedback, reviewPoints, type TestReviewer } from "./testReviewer.ts";
import type { Verifier } from "./verifier.ts";

export { GuardianUnavailableError };

export interface FabricationDeps {
  config: FactoryConfig;
  sbx: Sbx;
  agent: CodingAgent;
  verifier: Verifier;
  bus: ProgressBus;
  guardian?: Guardian;
  testReviewer?: TestReviewer;
  /** Pose à l'enfant les questions sur des règles ambiguës ; faux si aucune n'a pu être posée. */
  askChild?: (questions: Array<Ambiguity & { pointId: number }>) => Promise<boolean>;
  /** Décisions de l'enfant encore valables. */
  decisions?: () => Array<{ question: string; answer: string }>;
  /** Générateur de suffixes uniques (injecté pour des tests déterministes). */
  uniqueId?: () => string;
  /** Attente entre deux nouvelles tentatives après une erreur d'infrastructure (injectée pour les tests). */
  sleep?: (ms: number) => Promise<void>;
}

export type StepOutcome =
  | { ok: true; commit: string; attempts: number }
  | { ok: false; attempts: number; report: string; clarification?: true };

export type IterationOutcome = { ok: true } | { ok: false; failedStep: string; report: string; clarification?: true };

type AttemptResult =
  | { ok: true; commit: string }
  | { ok: false; feedback: string; fromReview?: true; progressed?: boolean; clarification?: true; fatal?: true; coverageOnly?: boolean };

const QUARANTINE = "quarantaine";

/** Plafond absolu d'essais d'une étape, même quand chaque essai corrige des points. */
const MAX_TOTAL_ATTEMPTS = 8;

/** Au-delà de ce nombre de réponses de l'enfant sur une étape, plus de nouvelle question. */
const MAX_BUILD_ANSWERS = 10;

const sameQuestion = (a: string, b: string) => a.toLowerCase().replace(/\s+/g, " ").trim() === b.toLowerCase().replace(/\s+/g, " ").trim();

/** Branche qui garde le dernier travail sans violation d'une étape relue. */
export const draftBranch = (stepId: string) => `brouillon/${stepId}`;

/** Branche qui garde un travail auquel il ne manque que des tests. */
export const coverageBranch = (stepId: string) => `couverture/${stepId}`;

/** Fichiers hors lib/ et test/ que les outils Flutter réécrivent seuls (en plus du dossier de la plateforme hôte). */
export const GENERATED_ARTIFACTS = ["pubspec.lock", "analysis_options.yaml"];

/** Script qui ramène chaque chemin à son état de la révision de base (ou le supprime s'il n'y existait pas). */
export function restoreGeneratedScript(base: string, paths: string[]): string {
  const quoted = paths.map((p) => `'${p.replace(/'/g, "")}'`).join(" ");
  // Chemin présent dans la base : on le désindexe (fichiers ajoutés puis commités ou indexés par l'agent),
  // on restaure la base, puis on supprime les fichiers non suivis. Chaque chemin modifié est signalé par « restored: ».
  return `# juego-restore\nfor p in ${quoted}; do if [ -n "$(git status --porcelain -- "$p")" ] || ! git diff --quiet "${base}" -- "$p" 2>/dev/null; then echo "restored: $p"; fi; if git cat-file -e "${base}:$p" 2>/dev/null; then git rm -rfq --cached -- "$p" 2>/dev/null; git checkout -q "${base}" -- "$p" && git clean -fdq -- "$p" || exit 1; else git rm -rfq --cached -- "$p" 2>/dev/null; rm -rf -- "$p"; fi; done`;
}

/**
 * Orchestration d'une itération de fabrication. Pour chaque étape du plan :
 * sandbox agent jetable → commits récupérés en quarantaine → contrôles
 * statiques sur l'hôte → Gardien sur les textes du jeu → vérification dans une
 * sandbox neuve → relecture des tests (si demandé) → fusion et verrouillage.
 * L'agent dit « terminé » ; c'est juego qui décide si c'est vrai.
 */
export class Fabrication {
  private readonly uniqueId: () => string;

  constructor(
    private readonly project: Project,
    private readonly deps: FabricationDeps,
  ) {
    this.uniqueId = deps.uniqueId ?? (() => Math.random().toString(36).slice(2, 8));
  }

  async runPlan(plan: PlanStep[]): Promise<IterationOutcome> {
    const done = new Set(this.project.readMeta().completedSteps);
    const remaining = plan.filter((s) => !done.has(s.id));
    for (const step of remaining) {
      this.deps.bus.emitProgress({
        type: "stepStarted",
        stepId: step.id,
        kidLabel: step.kidLabel,
        index: plan.indexOf(step) + 1,
        total: plan.length,
      });
      const outcome = await this.runStep(step);
      if (!outcome.ok && outcome.clarification) return { ok: false, failedStep: step.id, report: "", clarification: true };
      if (!outcome.ok) {
        this.project.journal({ kind: "stepFailed", step: step.id, attempts: outcome.attempts, report: outcome.report });
        this.deps.bus.emitProgress({
          type: "needsAdult",
          kidMessage: "Je bloque sur une étape difficile. Appelle un adulte pour qu'il m'aide !",
          report: outcome.report,
        });
        return { ok: false, failedStep: step.id, report: outcome.report };
      }
    }
    return { ok: true };
  }

  private restoredNote = "";
  /** Le travail à compléter n'a pas pu être replacé dans la sandbox : l'essai est reparti sans lui. */
  private completionLost = false;

  async runStep(step: PlanStep): Promise<StepOutcome> {
    try {
      return await this.runAttempts(step);
    } finally {
      await this.project.sourceGit.deleteBranch(coverageBranch(step.id)).catch(() => undefined);
    }
  }

  private async runAttempts(step: PlanStep): Promise<StepOutcome> {
    const openPoints = (): string[] =>
      PointLedger.load(this.project, step.id)
        .open()
        .map((p) => (p.seen > 1 ? `${REPEATED_PREFIX} ${p.text}` : p.text));
    const max = this.deps.config.pipeline.maxAttemptsPerStep;
    // Reprise : les points restés ouverts sont redonnés à l'agent.
    let feedback = openPoints().length > 0 ? reviewFeedback(openPoints()) : "";
    const cap = Math.max(MAX_TOTAL_ATTEMPTS, max);
    let failures = 0;
    let attempts = 0;
    // Dernière tentative écartée avant d'être gardée : son travail n'est pas dans le dépôt de la suivante.
    let discarded = false;
    const reports: string[] = [];
    let infraRetries = 0;
    // Couverture seule en défaut : les essais suivants complètent le travail gardé, sans le refaire.
    let completion: { missing: string; tries: number; tier: Tier } | undefined;
    let completions = 0;
    const unresolvedBlock = (): string[] =>
      openPoints().length > 0 ? [`Points de relecture de conformité non résolus à la fin :\n${reviewPoints(openPoints())}`] : [];
    // Les compléments s'ajoutent au plafond, y compris celui qui est programmé et pas encore lancé.
    const ceiling = () => cap + completions + (completion ? 1 : 0);
    for (let attempt = 1; failures < max && attempt <= ceiling(); attempt++) {
      attempts = attempt;
      this.restoredNote = "";
      this.completionLost = false;
      this.deps.bus.emitProgress({ type: "attempt", stepId: step.id, attempt, maxAttempts: Math.min(ceiling(), attempt + max - failures - 1) });
      // Un complément garde le niveau qui a produit le travail ; les compléments ne comptent pas pour l'escalade.
      const tier = completion?.tier ?? this.tierFor(step, attempt - completions);
      let result: AttemptResult;
      try {
        result = await this.attempt(step, attempt, tier, feedback, discarded, completion?.missing);
      } catch (error) {
        // Rien n'a été tenté : le dépôt du jeu doit d'abord être remis en état.
        if (error instanceof DirtyRepoError) {
          return { ok: false, attempts: attempt - 1, report: finalReport(error.message, reports, unresolvedBlock()) };
        }
        if (error instanceof MergeError) {
          this.project.journal({ kind: "mergeError", step: step.id, attempt, message: error.message });
          return { ok: false, attempts: attempt, report: finalReport(error.message, reports, unresolvedBlock()) };
        }
        // Une panne d'infrastructure n'est pas la faute du code produit : elle ne consomme pas
        // de tentative et est rejouée de façon bornée, avec un délai croissant.
        if (!(error instanceof CommandError)) throw error;
        const limit = this.deps.config.pipeline.maxInfraRetries;
        const detail = error.message;
        const final = infraRetries >= limit;
        this.project.journal({ kind: "infraError", step: step.id, attempt, retry: final ? undefined : infraRetries + 1, maxRetries: limit, final, message: detail });
        if (final) {
          const cause = `Erreur d'infrastructure, abandon après ${infraRetries} nouvelle(s) tentative(s) automatique(s) :\n${detail}`;
          return { ok: false, attempts: attempt, report: finalReport(cause, reports, unresolvedBlock()) };
        }
        const delay = this.deps.config.pipeline.infraRetryDelayMs * 2 ** infraRetries;
        infraRetries++;
        this.deps.bus.emitProgress({
          type: "agentActivity",
          stepId: step.id,
          kidMessage: "Petit souci technique, je réessaie dans un instant",
          technical: `Nouvelle tentative automatique ${infraRetries}/${limit} dans ${Math.round(delay / 1000)} s.\n${detail}`,
        });
        await this.sleep(delay);
        attempt--;
        continue;
      }
      if (result.ok) {
        this.deps.bus.emitProgress({ type: "stepCompleted", stepId: step.id });
        return { ok: true, commit: result.commit, attempts: attempt };
      }
      if (result.clarification) return { ok: false, attempts: attempt, report: "", clarification: true };
      // Aucun nouvel essai ne peut aboutir : l'agent n'a pas le droit de modifier ce qui bloque.
      if (result.fatal) {
        this.project.journal({ kind: "attemptRejected", step: step.id, attempt, tier, feedback: result.feedback.slice(0, 4000) });
        return { ok: false, attempts: attempt, report: finalReport(result.feedback, reports, unresolvedBlock()) };
      }
      // Parti sans le travail gardé, l'essai compte comme un essai ordinaire.
      if (this.completionLost) completion = undefined;
      if (completion) {
        completion.tries++;
        completions++;
      }
      const limit = this.deps.config.pipeline.maxCoverageAttempts;
      if ((completion || result.coverageOnly) && (completion?.tries ?? 0) < limit) {
        completion = { missing: result.coverageOnly ? result.feedback : completion!.missing, tries: completion?.tries ?? 0, tier };
        feedback = result.coverageOnly ? "" : `Ton dernier complément a été refusé et n'est pas dans le dépôt. Évite ces problèmes :\n${result.feedback}`;
        if (this.restoredNote) feedback += `${feedback ? "\n\n" : ""}${this.restoredNote}`;
        reports.push(`Tentative ${attempt} (${tier}) :\n${result.feedback}`);
        const kind = result.coverageOnly ? "coverageIncomplete" : "attemptRejected";
        this.project.journal({ kind, step: step.id, attempt, tier, feedback: result.feedback.slice(0, 4000) });
        this.deps.bus.emitProgress({
          type: "checkResult",
          stepId: step.id,
          ok: false,
          kidMessage: result.coverageOnly ? CHECK_MESSAGES.coverage : CHECK_MESSAGES.rejected,
          details: result.feedback.split("\n").slice(0, 20),
        });
        continue;
      }
      // Compléments épuisés : l'échec compte et le prochain essai repart de main.
      const abandoned = completion !== undefined && !result.fromReview;
      completion = undefined;
      if (!result.progressed) failures++;
      discarded = !result.fromReview;
      // Un rejet hors relecture ne doit pas faire oublier les points de relecture encore non corrigés.
      feedback =
        !result.fromReview && openPoints().length > 0
          ? `${result.feedback}\n\nPoints relevés par la relecture à une tentative précédente (non revérifiés depuis, à garder en tête) :\n${reviewPoints(openPoints())}`
          : result.feedback;
      if (abandoned) feedback = `Le travail que tu complétais est abandonné et n'est plus dans le dépôt : réimplémente tout ce qui manque pour l'étape, tests compris.\n${feedback}`;
      if (this.restoredNote) feedback += `\n\n${this.restoredNote}`;
      reports.push(`Tentative ${attempt} (${tier}) :\n${result.feedback}`);
      this.project.journal({ kind: "attemptRejected", step: step.id, attempt, tier, feedback: result.feedback.slice(0, 4000) });
      this.deps.bus.emitProgress({
        type: "checkResult",
        stepId: step.id,
        ok: false,
        kidMessage: CHECK_MESSAGES.rejected,
        details: result.feedback.split("\n").slice(0, 20),
      });
    }
    const last = reports.pop() ?? "";
    return { ok: false, attempts, report: finalReport(last, reports, unresolvedBlock()) };
  }

  /** Niveau de modèle : celui de l'étape, puis frontier après `escalateAfter` échecs. */
  tierFor(step: PlanStep, attempt: number): Tier {
    if (step.tier === "frontier") return "frontier";
    return attempt > this.deps.config.pipeline.escalateAfter ? "frontier" : step.tier;
  }

  private async attempt(
    step: PlanStep,
    attempt: number,
    tier: Tier,
    feedback: string,
    discarded: boolean,
    missingCoverage?: string,
  ): Promise<AttemptResult> {
    const { sbx, agent, bus } = this.deps;
    const git = this.project.sourceGit;
    await this.assertCleanRepo();
    this.relockCorrectedTests();
    const meta = this.project.readMeta();
    const lockedFiles = Object.fromEntries(
      Object.entries(meta.lockedFiles).filter(([path]) => !(step.updatesLockedTests && step.lockTestsUnder && path.startsWith(step.lockTestsUnder))),
    );
    const base = await git.head("main");
    const id = this.uniqueId();
    const agentBox = sandboxName(meta.slug, step.id, attempt, id, "a");
    const verifyBox = sandboxName(meta.slug, step.id, attempt, id, "v");
    const remote = sbx.remoteName(agentBox);
    let worktree: string | undefined;

    try {
      // 1. Sandbox de l'agent, clonée depuis le dépôt du jeu.
      await sbx.createAgentSandbox(agentBox, this.project.sourceDir, agentAllowedHosts(this.deps.config));
      await agent.prepare(agentBox, {
        agentsMd: buildAgentsMd({
          gameName: meta.name,
          dartPackage: meta.dartPackage,
          lockedPaths: [...Object.keys(lockedFiles), ...Object.keys(meta.lockedDirs).map((d) => `${d}/`)],
        }),
        inputs: this.collectInputs(),
      });
      const completing = missingCoverage !== undefined && (await this.restoreDraft(step, coverageBranch(step.id), base, agentBox));
      this.completionLost = missingCoverage !== undefined && !completing;
      const resumed = step.reviewTestsAgainstSpec ? await this.restoreDraft(step, draftBranch(step.id), base, agentBox) : false;
      const intro = !resumed
        ? "Ta tentative précédente a été refusée par les contrôles de juego. Corrige ces problèmes :"
        : discarded
          ? "Le dépôt contient ton dernier travail accepté par les contrôles : ne le réécris pas. Ta dernière tentative a été refusée et n'y est pas. Repars du dépôt en évitant ces problèmes :"
          : "Ton travail précédent est déjà dans le dépôt : ne le réécris pas. Corrige uniquement les points suivants, sans toucher au reste :";
      const prompt = completing
        ? `${step.prompt}\n\n${completionPrompt(missingCoverage, feedback)}`
        : missingCoverage !== undefined
          ? `${step.prompt}\n\n${lostCompletionPrompt(missingCoverage, feedback)}`
        : feedback
          ? `${step.prompt}\n\n${intro}\n${feedback}`
        : resumed
          ? `${step.prompt}\n\nTon travail précédent est déjà dans le dépôt : complète-le sans le réécrire.`
          : step.prompt;
      const run = await agent.run(agentBox, prompt, tier, (event) => this.relayAgentEvent(step.id, event));
      this.project.journal({ kind: "agentRun", step: step.id, attempt, tier, exitCode: run.exitCode, tokens: run.tokens, summary: run.summary.slice(0, 2000) });
      this.project.journal({
        kind: "llmUsage",
        role: "codingAgent",
        tier,
        model: run.model,
        promptTokens: run.tokensIn ?? 0,
        completionTokens: run.tokensOut ?? 0,
        tokens: run.tokens,
        durationMs: run.durationMs,
      });
      const unreachable = unreachableModelError(run);
      if (unreachable)
        return {
          ok: false,
          fatal: true,
          feedback: `Le modèle ${run.model} est injoignable depuis l'atelier : ${unreachable}\nUn adulte doit vérifier que le serveur du modèle est démarré et que sa clé est bonne, relancer « Confier les clés à l'atelier » (ou « juego installer »), puis reprendre la fabrication.`,
        };
      if (run.timedOut) return { ok: false, feedback: "L'agent a dépassé le temps maximal. Découpe le travail et va à l'essentiel." };

      // 1b. Les artefacts réécrits par `flutter pub get` ne viennent pas d'un choix de l'agent : retour à l'état de base.
      const restore = await sbx.bash(agentBox, restoreGeneratedScript(base, [...GENERATED_ARTIFACTS, meta.hostPlatform]));
      const restored = (restore.stdout ?? "").split("\n").filter((l) => l.startsWith("restored: ")).map((l) => l.slice(10));
      this.project.journal({ kind: "generatedRestored", step: step.id, attempt, exitCode: restore.exitCode, paths: restored });
      if (restored.length > 0) this.restoredNote = `Note : ces fichiers générés par les outils Flutter ont été ramenés à leur état d'origine avant le contrôle (ne les modifie pas) : ${restored.join(", ")}.`;

      // 2. Commit dans la sandbox puis récupération en quarantaine.
      await sbx.bash(
        agentBox,
        `git add -A && (git -c user.name="Atelier" -c user.email=atelier@sandbox commit -q -m "${step.id} (tentative ${attempt})" || true)`,
      );
      await this.journalBlockedNetwork(step.id);
      await git.fetchInto(remote, "HEAD", QUARANTINE);
      const candidate = await git.head(QUARANTINE);
      // Un agent interrompu par une erreur ne prouve pas qu'il n'y avait rien à faire.
      if (candidate === base && !(step.allowNoChange && run.exitCode === 0)) return { ok: false, feedback: "Aucune modification n'a été produite." };
      if (!(await git.isAncestor(base, candidate)))
        return { ok: false, feedback: "L'historique git a été réécrit. Travaille uniquement par nouveaux commits." };

      // 3. Contrôles statiques sur l'hôte, sans rien exécuter.
      bus.emitProgress({ type: "checking", stepId: step.id, kidMessage: CHECK_MESSAGES.staticChecks });
      const changed = await git.changedFiles(base, candidate);
      worktree = await git.addWorktree(QUARANTINE);
      const report = runStaticChecks({
        dir: worktree,
        dartPackage: meta.dartPackage,
        lockedFiles,
        lockedDirs: meta.lockedDirs,
        changedFiles: changed,
      });
      if (report.violations.length > 0) {
        return { ok: false, feedback: report.violations.map((v) => `- [${v.code}] ${v.path ?? ""} ${v.detail}`).join("\n") };
      }
      if (step.criteria.requireTestsUnder) {
        const prefix = step.criteria.requireTestsUnder;
        const tests = listFiles(join(worktree, prefix)).filter((f) => f.endsWith("_test.dart"));
        if (tests.length === 0) return { ok: false, feedback: `Aucun fichier de test trouvé dans ${prefix}.` };
      }

      // 4. Gardien sur tous les textes du jeu (chaînes ARB).
      if (this.deps.guardian && report.arbStrings.length > 0) {
        bus.emitProgress({ type: "checking", stepId: step.id, kidMessage: CHECK_MESSAGES.guardian });
        const problems = await this.deps.guardian.checkGameTexts(report.arbStrings);
        const unavailable = problems.find((p) => p.verdict.decision === "unavailable");
        if (unavailable) throw new GuardianUnavailableError(unavailable.verdict.error);
        if (problems.length > 0)
          return {
            ok: false,
            feedback: `Le Gardien demande de reformuler les textes du jeu (lib/l10n/app_fr.arb). Retire notamment tout prénom, nom, adresse, téléphone ou e-mail, y compris dans le titre de l'application.\n${problems.map((p) => `- ${p.key === "*" ? "ensemble des textes" : p.key} : ${p.verdict.category ?? "à reformuler"}${p.verdict.alternative ? ` ; proposition du Gardien : ${p.verdict.alternative}` : ""}`).join("\n")}`,
          };
      }

      // 5. Vérification dans une sandbox neuve, sans LLM ni réseau.
      bus.emitProgress({ type: "checking", stepId: step.id, kidMessage: CHECK_MESSAGES.verify });
      const coreFiles = listFiles(join(worktree, "lib", "core"))
        .filter((f) => f.endsWith(".dart"))
        .filter((f) => hasExecutableCode(readFileSync(f, "utf8")))
        .map((f) => toPosix(relative(worktree!, f)));
      const verification = await this.deps.verifier.verify(QUARANTINE, step.criteria, coreFiles, verifyBox);
      this.project.journal({
        kind: "verification",
        step: step.id,
        attempt,
        ok: verification.ok,
        analyzeOk: verification.analyzeOk,
        testsOk: verification.testsOk,
        coverage: verification.coverage?.percent,
      });
      if (!verification.ok) {
        const coverageOnly = verification.coverageOnly === true;
        if (coverageOnly) await git.git(["branch", "-f", coverageBranch(step.id), candidate]);
        return { ok: false, feedback: verification.failures.join("\n\n"), coverageOnly };
      }

      // Travail accepté par tous les contrôles : le prochain essai repartira de lui. main et les verrous ne bougent pas.
      if (step.reviewTestsAgainstSpec) await git.git(["branch", "-f", draftBranch(step.id), candidate]);

      // 6. Relecture des tests contre la spécification, avant verrouillage.
      if (step.reviewTestsAgainstSpec && step.lockTestsUnder && this.deps.testReviewer) {
        const prefix = step.lockTestsUnder;
        // Tests déverrouillés : toujours relire, une suppression seule ne doit pas passer sans contrôle.
        const mustReview = step.updatesLockedTests || changed.some((c) => c.path.startsWith(prefix) && c.status !== "D");
        if (mustReview) {
          // Tous les tests verrouillables (anciens et nouveaux) : sinon les exemples déjà couverts paraîtraient absents.
          const allTests = listFiles(join(worktree!, prefix)).map((f) => ({ path: toPosix(relative(worktree!, f)), content: readFileSync(f, "utf8") }));
          const coreApi = listFiles(join(worktree!, "lib", "core"))
            .filter((f) => f.endsWith(".dart"))
            .map((f) => ({ path: toPosix(relative(worktree!, f)), content: readFileSync(f, "utf8") }));
          const ledger = PointLedger.load(this.project, step.id);
          const lockedTests = Object.keys(lockedFiles).filter((path) => path.startsWith(prefix));
          const review = await this.deps.testReviewer.review(readFileSync(this.project.specificationPath, "utf8"), allTests, {
            coreApi,
            previousIssues: ledger.tagged("open"),
            fixedIssues: ledger.tagged("fixed"),
            decisions: this.deps.decisions?.(),
            lockedTests,
            // Tests déverrouillés : le relecteur compare avec les anciens pour repérer une vérification perdue.
            previousTests: step.updatesLockedTests ? await this.previousTests(base, prefix, changed) : [],
          });
          // Un verdict sans motif n'apprend rien sur les points connus : le registre reste tel quel.
          const corrected = review.unexplained ? 0 : ledger.apply(review.issues, review.ambiguities, review.fixed);
          this.project.journal({ kind: "testReview", step: step.id, compliant: review.compliant, issues: review.issues, outOfScope: review.outOfScope });
          if (!review.compliant) {
            const blocking = (review.lockedContradictions ?? []).filter((path) => lockedTests.includes(path));
            if (blocking.length > 0) {
              this.project.updateMeta((m) => ({ ...m, contestedTests: blocking }));
              return {
                ok: false,
                fatal: true,
                feedback: `Un test verrouillé contredit la spécification et l'atelier n'a pas le droit de le modifier : ${blocking.join(", ")}. Réessayer ne changerait rien. Un adulte doit corriger la spécification, ou bien corriger (ou supprimer) ce test dans ${this.project.sourceDir} et enregistrer la correction avec « git commit », puis reprendre la fabrication.\n${reviewPoints(review.issues)}`,
              };
            }
            // Question déjà tranchée : la réponse connue devient la correction, sans reposer la question.
            const decisions = this.deps.decisions?.() ?? [];
            ledger.recordAnswers(
              ledger.unanswered().flatMap((p) => {
                const known = decisions.find((d) => sameQuestion(d.question, p.question.question));
                return known ? [{ id: p.id, answer: known.answer }] : [];
              }),
            );
            const answered = ledger.points.filter((p) => p.answer !== undefined).length;
            const questions = answered >= MAX_BUILD_ANSWERS ? [] : ledger.unanswered().map((p) => ({ ...p.question, pointId: p.id }));
            if (step.askChild && questions.length > 0 && (await this.deps.askChild?.(questions))) return { ok: false, feedback: "", clarification: true };
            const open = ledger.open().map((p) => (p.seen > 1 ? `${REPEATED_PREFIX} ${p.text}` : p.text));
            return { ok: false, feedback: reviewFeedback(open.length > 0 ? open : review.issues), fromReview: true, progressed: corrected > 0 };
          }
        }
      }

      // 7. Fusion en avance rapide, verrouillage, commit de la progression.
      await this.merge(step.id, candidate);
      try {
        this.lockAfterStep(step, worktree);
        this.project.updateMeta((m) => ({
          ...m,
          completedSteps: [...m.completedSteps, step.id],
          // La relecture vient de valider les tests : plus rien n'est contesté.
          contestedTests: step.reviewTestsAgainstSpec ? [] : m.contestedTests,
        }));
        await git.tag(`etape-${step.id}`);
        if (step.reviewTestsAgainstSpec) {
          await git.deleteBranch(draftBranch(step.id));
          PointLedger.load(this.project, step.id).remove();
        }
      } catch (error) {
        // L'étape est déjà fusionnée : la rejouer refairait le travail sur un main modifié. Pas de nouvelle tentative.
        throw new PostMergeError(step.id, error);
      }
      this.project.journal({ kind: "stepMerged", step: step.id, attempt, commit: candidate });
      bus.emitProgress({ type: "checkResult", stepId: step.id, ok: true, kidMessage: CHECK_MESSAGES.passed, details: [] });
      return { ok: true, commit: candidate };
    } finally {
      await sbx.remove(agentBox).catch(() => undefined);
      if (worktree) await git.removeWorktree(worktree).catch(() => undefined);
      await git.deleteBranch(QUARANTINE).catch(() => undefined);
      await git.removeRemote(remote).catch(() => undefined);
    }
  }

  /** Versions de `base` des tests sous `prefix` modifiés ou supprimés depuis. */
  private async previousTests(base: string, prefix: string, changed: Array<{ status: string; path: string }>) {
    const before = changed.filter((c) => c.status !== "A" && c.path.startsWith(prefix));
    return Promise.all(before.map(async (c) => ({ path: c.path, content: await this.project.sourceGit.git(["show", `${base}:${c.path}`]) })));
  }

  /**
   * Un test signalé comme contraire à la spécification, puis corrigé ou supprimé
   * par un adulte (dépôt propre, donc enregistré), reçoit sa nouvelle empreinte.
   * Les autres fichiers verrouillés restent intouchables.
   */
  private relockCorrectedTests(): void {
    const meta = this.project.readMeta();
    const locks = { ...meta.lockedFiles };
    const corrected: string[] = [];
    for (const path of meta.contestedTests) {
      const file = join(this.project.sourceDir, path);
      const hash = existsSync(file) ? sha256(readFileSync(file)) : undefined;
      if (!(path in locks) || hash === locks[path]) continue;
      if (hash === undefined) delete locks[path];
      else locks[path] = hash;
      corrected.push(path);
    }
    if (corrected.length === 0) return;
    this.project.updateMeta((m) => ({ ...m, lockedFiles: locks, contestedTests: m.contestedTests.filter((p) => !corrected.includes(p)) }));
    this.project.journal({ kind: "relockedByAdult", files: corrected });
  }

  /** Un dépôt modifié ferait échouer la fusion après tout le travail de l'agent : arrêt avant de le lancer. */
  private async assertCleanRepo(): Promise<void> {
    const git = this.project.sourceGit;
    await git.ignoreFileModes();
    const changes = await git.localChanges();
    const untracked = await git.untrackedFiles(["lib", "test"]);
    if (changes === "" && untracked === "") return;
    const parts = [`Le dépôt du jeu (${this.project.sourceDir}) a été modifié en dehors de juego. Un adulte doit le remettre en état, puis reprendre la fabrication.`];
    if (changes !== "")
      parts.push(
        `Fichiers modifiés, à annuler avec « git restore --staged --worktree . » dans ce dossier. Ne les enregistre pas avec git : un fichier verrouillé enregistré ferait refuser tous les essais suivants (sauf un test que juego vous a demandé de corriger, à enregistrer avec « git commit »).\n${changes}`,
      );
    if (untracked !== "") parts.push(`Fichiers ajoutés, à déplacer hors de ce dossier ou à supprimer :\n${untracked}`);
    throw new DirtyRepoError(parts.join("\n\n"));
  }

  /**
   * Fusionne le travail accepté. Un verrou git momentané (éditeur ouvert sur le
   * dépôt) est attendu sans refaire le travail ; tout autre refus arrête la fabrication.
   */
  private async merge(stepId: string, candidate: string): Promise<void> {
    const { maxInfraRetries, infraRetryDelayMs } = this.deps.config.pipeline;
    for (let retry = 0; ; retry++) {
      try {
        await this.project.sourceGit.fastForward("main", candidate);
        return;
      } catch (error) {
        if (!(error instanceof CommandError)) throw error;
        if (retry >= maxInfraRetries || !GIT_LOCK_ERROR.test(error.message)) throw new MergeError(stepId, error);
        this.project.journal({ kind: "mergeRetry", step: stepId, retry: retry + 1, message: error.message });
        await this.sleep(infraRetryDelayMs * 2 ** retry);
      }
    }
  }

  private sleep(ms: number): Promise<void> {
    return (this.deps.sleep ?? ((d: number) => new Promise<void>((r) => setTimeout(r, d))))(ms);
  }

  /** Replace dans la sandbox le travail gardé, s'il part toujours de main. */
  private async restoreDraft(step: PlanStep, branch: string, base: string, agentBox: string): Promise<boolean> {
    const git = this.project.sourceGit;
    if (!(await git.isAncestor(base, branch))) return false;
    const patch = await git.git(["diff", "--binary", "--no-renames", base, branch]);
    if (patch === "") return false;
    const applied = await this.deps.sbx.bash(agentBox, "# juego-draft\ngit apply --index --whitespace=nowarn", { stdin: patch });
    if (applied.exitCode !== 0) this.project.journal({ kind: "draftNotRestored", step: step.id, message: applied.stderr.slice(-1000) });
    return applied.exitCode === 0;
  }

  private lockAfterStep(step: PlanStep, worktree: string): void {
    if (!step.lockTestsUnder) return;
    const prefix = step.lockTestsUnder;
    const locks: Record<string, string> = {};
    for (const file of listFiles(join(worktree, prefix))) {
      const rel = toPosix(relative(worktree, file));
      locks[rel] = sha256(readFileSync(file));
    }
    // Les anciennes empreintes du dossier sont remplacées : un test périmé supprimé ne doit pas rester exigé.
    this.project.updateMeta((m) => ({
      ...m,
      lockedFiles: { ...Object.fromEntries(Object.entries(m.lockedFiles).filter(([path]) => !path.startsWith(prefix))), ...locks },
    }));
    this.project.journal({ kind: "locked", step: step.id, files: Object.keys(locks) });
  }

  private collectInputs(): Record<string, string> {
    const inputs: Record<string, string> = {};
    const add = (name: string, path: string) => {
      if (existsSync(path)) inputs[name] = readFileSync(path, "utf8");
    };
    add("architecture-technique.md", this.project.architecturePath);
    add("specification.md", this.project.specificationPath);
    add("design.md", this.project.designNotesPath);
    add("design-tokens.json", this.project.designTokensPath);
    return inputs;
  }

  private relayAgentEvent(stepId: string, event: AgentEvent): void {
    const kidMessage = kidMessageForAgentEvent(event);
    if (!kidMessage) return;
    const technical = event.kind === "tool" ? `${event.tool} ${event.target ?? ""}` : event.kind === "error" ? event.message : "";
    this.deps.bus.emitProgress({ type: "agentActivity", stepId, kidMessage, technical });
  }

  private async journalBlockedNetwork(stepId: string): Promise<void> {
    const log = await this.deps.sbx.policyLog().catch(() => ({ allowed: [], blocked: [] }));
    if (log.blocked.length > 0) this.project.journal({ kind: "networkBlocked", step: stepId, blocked: log.blocked.slice(0, 50) });
  }
}

function completionPrompt(missing: string, lastRejection: string): string {
  const parts = [
    `Le travail demandé ci-dessus est DÉJÀ dans le dépôt et passe l'analyse et les tests : ne le réécris pas. Il ne manque que la couverture de tests :\n${missing}`,
    "Ajoute uniquement, dans test/, les tests qui exécutent les lignes listées (dans un nouveau fichier si les tests existants sont verrouillés). Ne modifie lib/core que pour supprimer une ligne réellement inatteignable, sans changer les règles.",
  ];
  if (lastRejection) parts.push(lastRejection);
  return parts.join("\n\n");
}

function lostCompletionPrompt(missing: string, lastRejection: string): string {
  const parts = [
    `Ton travail précédent n'a pas pu être replacé dans le dépôt : réalise toute l'étape, avec des tests qui couvrent tout lib/core. Voici ce qui manquait à ce travail (les numéros de ligne s'y rapportent) :\n${missing}`,
  ];
  if (lastRejection) parts.push(lastRejection);
  return parts.join("\n\n");
}

/** Verrou d'un dépôt git ; les noms sont stables quelle que soit la langue de git. */
const GIT_LOCK_ERROR = /\b(?:index|HEAD|main)\.lock\b/;

/** Dépôt du jeu modifié en dehors de juego : un adulte doit intervenir. */
export class DirtyRepoError extends Error {}

/** Fusion refusée : le dépôt du jeu est en cause, refaire le travail de l'agent n'y changerait rien. */
export class MergeError extends Error {
  constructor(stepId: string, cause: Error) {
    super(`L'étape « ${stepId} » a passé les contrôles mais sa fusion dans le dépôt du jeu a échoué :\n${cause.message}`);
  }
}

/** Rapport pour l'adulte : la cause de l'arrêt d'abord, les rejets précédents ensuite. */
function finalReport(cause: string, earlier: string[], unresolved: string[]): string {
  const history = earlier.length > 0 ? ["Rejets précédents :", ...earlier] : [];
  return [cause, ...history, ...unresolved].join("\n\n");
}

/** Échec après la fusion d'une étape : jamais rejoué automatiquement. */
export class PostMergeError extends Error {
  constructor(stepId: string, cause: unknown) {
    super(`L'étape « ${stepId} » est fusionnée mais sa finalisation a échoué : ${(cause as Error).message}`);
  }
}

export function sandboxName(slug: string, stepId: string, attempt: number, id: string, role: "a" | "v"): string {
  const safe = `juego-${slug}-${stepId}-${attempt}-${id}-${role}`.toLowerCase().replace(/[^a-z0-9-]/g, "-");
  return safe.length <= 63 ? safe : `juego-${sha256(safe).slice(0, 20)}-${role}`;
}

function toPosix(p: string): string {
  return p.split(sep).join("/");
}
