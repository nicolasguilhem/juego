import { existsSync, realpathSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { OpencodeAgent, sandboxKeyEnv, providerHost } from "./agent/opencode.ts";
import { type FactoryConfig, providerById } from "./config.ts";
import { type FactoryEvent, transition } from "./domain/factoryState.ts";
import { Guardian } from "./guardrails/guardian.ts";
import { Budget, type FetchLike, LlmClient } from "./llm/client.ts";
import { HostBuilder, GameLauncher, WebBuilder, type WebBuildResult, webBuildDir } from "./pipeline/builder.ts";
import { ExportError, type ExportFailure } from "./pipeline/exportError.ts";
import { EXPORT_TARGETS, type ExportTarget, type InstallGuide, TARGET_LABELS, installGuide, isExportTarget } from "./pipeline/exportTargets.ts";
import { type BuildMethod, type ExportRecord, type ExportState, Exporter, archivePath, readExportState, writeExportState } from "./pipeline/exporter.ts";
import { Fabrication, GuardianUnavailableError } from "./pipeline/fabrication.ts";
import { PointLedger } from "./pipeline/ledger.ts";
import { type PlanStep, deltaPlan, initialPlan, webFixStep } from "./pipeline/plan.ts";
import { LlmTestReviewer } from "./pipeline/testReviewer.ts";
import { SandboxVerifier } from "./pipeline/verifier.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { RecordingRunner } from "./process/recordingRunner.ts";
import type { CommandRunner } from "./process/runner.ts";
import { ProgressBus, type SpecStep, specStepMessage } from "./progress/events.ts";
import { Sbx } from "./sandbox/sbx.ts";
import { type Project, type HostPlatform, type ProjectMeta, ProjectStore, detectHostPlatform } from "./storage/projectStore.ts";
import { ProjectInitializer, TEMPLATE_DIR } from "./template/initializer.ts";
import { DESIGN_FINISH_LABEL, SPEC_FINISH_LABEL, type Sheet, type SlotDefinition, isComplete, missingSlots } from "./workshops/common.ts";
import { DESIGN_REJECTION_REASONS, DESIGN_SLOTS, DesignWorkshop, displayDesignValue } from "./workshops/designWorkshop.ts";
import { FeedbackWorkshop } from "./workshops/feedbackWorkshop.ts";
import { SPEC_REJECTION_REASONS, SPEC_SLOTS, SpecWorkshop } from "./workshops/specWorkshop.ts";

/** Spécification d'exemple utilisée comme modèle par le Rédacteur. */
export const EXAMPLE_SPEC_PATH = join(TEMPLATE_DIR, "..", "..", "docs", "exemples", "specification-mastermind.md");
/** Architecture technique de référence, figée dans chaque nouveau projet. */
export const DEFAULT_ARCHITECTURE_PATH = join(TEMPLATE_DIR, "..", "..", "docs", "exemples", "architecture-technique.md");

export type FabricateResult =
  | { status: "ready"; executable: string }
  | { status: "needsAdult"; report: string }
  | { status: "clarification" }
  | { status: "paused"; reason: string };

export interface DoctorCheck {
  id: string;
  ok: boolean;
  message: string;
}

export interface FactoryOptions {
  fetch?: FetchLike;
  env?: Record<string, string | undefined>;
  bus?: ProgressBus;
  /** Dossier que la sandbox ne peut pas recréer (par défaut `/root`) ; remplaçable pour les tests. */
  rootHome?: string;
  /** Intervalle de suivi d'un emballage sur GitHub ; remplaçable pour les tests. */
  exportPollMs?: number;
  /** Système de la machine qui emballe ; remplaçable pour les tests. */
  exportHost?: HostPlatform;
}

/** Message d'erreur listant les cases qu'il reste à finir. */
function incompleteMessage(missing: Array<{ label: string }>): string {
  return `Il reste encore à finir : ${missing.map((m) => m.label).join(", ")}.`;
}

/** Message montré à l'enfant quand la rédaction échoue : le détail technique reste réservé au parent. */
const CLARIFICATION_PENDING_MESSAGE = "J'ai encore une question pour toi avant de finir ta fiche : réponds-moi dans la discussion !";
const DRAFT_FAILED_MESSAGE = "Je n'ai pas réussi à finir cette étape cette fois-ci. Ce n'est pas de ta faute ! Réessaie dans un instant, et si ça recommence, demande à un adulte de regarder.";

/** Nombre de corrections que l'agent peut tenter par fabrication quand la version web ne compile pas. */
const MAX_WEB_REPAIRS = 2;

/** Un tour d'entretien (ou une rédaction) est déjà en cours pour ce projet. */
export class BusyError extends Error {}

export interface ExportOverview {
  /** L'enfant attend qu'un adulte valide. */
  requested: boolean;
  running: boolean;
  targets: Array<{ target: ExportTarget; label: string; method: BuildMethod; record?: ExportRecord; guide?: InstallGuide }>;
}

/** Point d'entrée unique de juego, utilisé par le CLI et par l'interface. */
export class Factory {
  private readonly interviewing = new Set<string>();
  /** Projets dont les idées choisies sont en train d'être intégrées. */
  private readonly applying = new Set<string>();
  /** Versions web en construction ou en attente : la dernière demande de chaque projet. */
  private readonly webTasks = new Map<string, Promise<unknown>>();
  /** File unique des constructions web : une seule à la fois, tous projets confondus. */
  private webQueue: Promise<unknown> = Promise.resolve();
  /** Versions dont la reconstruction web a déjà été tentée par `ensureWeb`. */
  private readonly webAttempts = new Set<string>();
  /** Jeux en cours d'emballage, et file unique de ces constructions. */
  private readonly exporting = new Set<string>();
  private exportQueue: Promise<unknown> = Promise.resolve();
  /** Étapes déjà franchies par la rédaction en cours, par projet : une page rechargée les retrouve. */
  private readonly specProgress = new Map<string, string[]>();
  readonly store: ProjectStore;
  readonly bus: ProgressBus;
  readonly sbx: Sbx;
  private readonly env: Record<string, string | undefined>;
  private readonly runner: CommandRunner;
  private readonly recorder: RecordingRunner;
  /** Projet en cours de fabrication dans le contexte asynchrone courant (plusieurs fabrications peuvent coexister). */
  private readonly fabricating = new AsyncLocalStorage<Project>();

  constructor(
    readonly config: FactoryConfig,
    runner: CommandRunner,
    private readonly options: FactoryOptions = {},
  ) {
    this.recorder = new RecordingRunner(runner);
    this.runner = this.recorder;
    this.store = new ProjectStore(config.projectsDir, this.recorder);
    this.bus = options.bus ?? new ProgressBus();
    this.bus.onProgress((event) => this.fabricating.getStore()?.journal({ kind: "progress", event }));
    this.env = options.env ?? process.env;
    this.sbx = new Sbx(this.recorder, {
      command: config.sandbox.sbxCommand,
      flutterKit: resolveKit(config.sandbox.flutterKit),
      agentWorkload: config.sandbox.agentWorkload,
      verifyWorkload: config.sandbox.verifyWorkload,
    });
  }

  private llmFor(project: Project): LlmClient {
    const used = project
      .readJournal()
      .filter((e) => e.kind === "llmUsage")
      .reduce((n, e) => n + Number(e.tokens ?? 0), 0);
    return new LlmClient(this.config, new Budget(this.config.llm.maxTokensPerProject, used), {
      fetch: this.options.fetch,
      env: this.env,
      onRetry: (role, info) => project.journal({ kind: "llmRetry", role, ...info }),
      onError: (role, cause) => project.journal({ kind: "llmError", role, cause }),
      onUsage: (role, tier, usage, meta) =>
        project.journal({
          kind: "llmUsage",
          role,
          tier,
          model: meta.model,
          provider: meta.provider,
          promptTokens: usage.promptTokens,
          completionTokens: usage.completionTokens,
          tokens: usage.promptTokens + usage.completionTokens,
          durationMs: usage.durationMs,
        }),
    });
  }

  /**
   * Crée un projet à partir d'entrants de référence fournis par un adulte
   * (par exemple la spécification Mastermind) : les phases 1 à 4 sont
   * considérées comme validées et tracées comme telles dans le journal.
   */
  async createFromReferenceInputs(input: {
    name: string;
    architecturePath: string;
    specificationPath: string;
    designTokensPath?: string;
  }): Promise<Project> {
    const project = await this.store.create(input);
    project.journal({ kind: "referenceInputs", note: "Spécification et design fournis par un adulte ; phases 1 à 4 non jouées." });
    let state = project.readMeta().state;
    const events: FactoryEvent[] = [{ type: "specReady" }, { type: "specApproved" }, { type: "designReady" }, { type: "designApproved" }];
    for (const event of events) {
      const result = transition(state, event);
      if (!result.ok) throw new Error(`Transition refusée : ${result.error.event} en phase ${result.error.phase}`);
      state = result.state;
    }
    project.setState(state);
    return project;
  }

  /** Nouveau projet d'enfant : il commence par l'entretien de l'idée (phase 1). */
  async createProject(name: string, architecturePath = DEFAULT_ARCHITECTURE_PATH): Promise<Project> {
    return this.store.create({ name, architecturePath });
  }

  private workshops(project: Project, onStep?: (step: SpecStep, attempt: number) => void) {
    const llm = this.llmFor(project);
    const guardian = new Guardian({ llm });
    const spec = new SpecWorkshop({ project, llm, guardian, exampleSpecPath: EXAMPLE_SPEC_PATH, onStep });
    const design = new DesignWorkshop({ project, llm, guardian });
    const feedback = new FeedbackWorkshop({ project, llm, guardian, design });
    return { spec, design, feedback };
  }

  private expectPhase(project: Project, ...phases: string[]): void {
    const phase = project.readMeta().state.phase;
    if (!phases.includes(phase)) throw new Error(`Action impossible en phase « ${phase} ».`);
  }

  /** Un seul tour d'entretien à la fois par projet : sinon les réponses se croisent et la fiche s'écrase. */
  private async exclusiveTurn<T>(slug: string, run: () => Promise<T>): Promise<T> {
    if (this.interviewing.has(slug)) throw new BusyError("Attends la réponse à ton dernier message avant d'en envoyer un autre.");
    this.interviewing.add(slug);
    try {
      return await run();
    } finally {
      this.interviewing.delete(slug);
    }
  }

  /** Phase 1 : un message de l'enfant à l'Interviewer. */
  async specMessage(slug: string, text: string) {
    const project = this.store.open(slug);
    this.expectPhase(project, "specInterview", "buildClarification");
    return this.exclusiveTurn(slug, async () => {
      // Dernière clarification résolue : l'enfant est invité à recliquer sur le bouton de fin.
      return this.workshops(project).spec.message(text);
    });
  }

  /** Fin de la phase 1 : rédaction contrôlée, carte d'identité, passage à la porte 1. */
  async specDraft(slug: string) {
    return this.runSpecDraft(slug, false);
  }

  /** Espace parent : brouillon refusé gardé par la rédaction, avec ses remarques. */
  specRejectedDraft(slug: string): { markdown: string; issues: string[] } | null {
    const project = this.store.open(slug);
    return this.workshops(project).spec.rejectedDraft() ?? null;
  }

  /** Espace parent : relance la rédaction à partir du brouillon refusé, en ne corrigeant que ses remarques. */
  async specRepair(slug: string) {
    const project = this.store.open(slug);
    if (this.workshops(project).spec.hasOpenClarification()) throw new Error(CLARIFICATION_PENDING_MESSAGE);
    return this.runSpecDraft(slug, true);
  }

  private async runSpecDraft(slug: string, fromRejected: boolean) {
    const project = this.store.open(slug);
    this.expectPhase(project, "specInterview", "buildClarification");
    const building = project.readMeta().state.phase === "buildClarification";
    const { spec } = this.workshops(project, (step, attempt) => {
      const kidMessage = specStepMessage(step, attempt);
      const steps = [...(this.specProgress.get(slug) ?? []), kidMessage];
      this.specProgress.set(slug, steps);
      project.journal({ kind: "specStep", step, attempt });
      this.bus.emitProgress({ type: "specStep", slug, step, attempt, index: steps.length - 1, kidMessage });
    });
    let seed = fromRejected ? spec.rejectedDraft() : undefined;
    if (fromRejected && !seed) throw new Error("Aucun brouillon à corriger pour ce jeu.");
    return this.exclusiveTurn(slug, async () => {
      // Une page qui n'a pas lancé la sauvegarde n'apprend son échec que par `specDone`.
      let failure: string | undefined = DRAFT_FAILED_MESSAGE;
      try {
        const sheet = spec.files.readSheet(SPEC_SLOTS);
        if (!isComplete(sheet, SPEC_SLOTS)) {
          const missing = missingSlots(sheet, SPEC_SLOTS).map((m) => ({ id: m.id, label: m.label }));
          return { ok: false as const, issues: [incompleteMessage(missing)], missing: missing.map((m) => m.label) };
        }
        if (!fromRejected && spec.readClarifications()) {
          if (spec.hasOpenClarification()) {
            const question = spec.repostOpenClarification();
            return { ok: false as const, issues: [CLARIFICATION_PENDING_MESSAGE], kidMessage: CLARIFICATION_PENDING_MESSAGE, clarification: true as const, pending: true as const, question };
          }
          seed = spec.clarifiedSeed();
        }
        // Question née pendant la fabrication : la réponse devient aussi une correction des tests.
        if (building) {
          const answered = (spec.readClarifications()?.items ?? []).flatMap((i) => {
            const id = /^\[fabrication P(\d+)\]/.exec(i.source)?.[1];
            return id && i.answer !== undefined ? [{ id: Number(id), answer: i.answer }] : [];
          });
          PointLedger.load(project, "2a-tests-noyau").recordAnswers(answered);
        }
        // Une incohérence fonctionnelle est levée avec l'enfant ; l'adulte qui relance le brouillon n'est pas l'enfant.
        const drafted = await spec.draft(undefined, seed, { askChild: !fromRejected });
        if (!drafted.ok && drafted.clarifications) {
          failure = undefined;
          return { ...drafted, kidMessage: drafted.clarifications[0]!.question, clarification: true as const };
        }
        if (!drafted.ok) return { ...drafted, kidMessage: DRAFT_FAILED_MESSAGE };
        if (building) {
          // Pas de nouvelle validation de la fiche : l'enfant vient de trancher lui-même. La spécification
          // est déjà enregistrée : un échec de la carte d'identité ne doit pas retenir la fabrication.
          this.applyEvent(project, { type: "clarificationsAnswered" });
          const card = await spec.kidCard().catch((error: unknown) => {
            project.journal({ kind: "kidCardFailed", error: error instanceof Error ? error.message : String(error) });
            return spec.readCard();
          });
          failure = undefined;
          return { ok: true as const, card };
        }
        const card = await spec.kidCard();
        this.applyEvent(project, { type: "specReady" });
        failure = undefined;
        return { ok: true as const, card };
      } finally {
        if (this.specProgress.delete(slug)) this.bus.emitProgress({ type: "specDone", slug, ...(failure ? { kidMessage: failure } : {}) });
      }
    });
  }

  /** Porte 1 : décision de l'enfant, avec trace de la présence d'un adulte. */
  async specGate(slug: string, decision: { approved: boolean; reason?: string; detail?: string; adultPresent: boolean }) {
    const project = this.store.open(slug);
    this.expectPhase(project, "specGate");
    project.journal({ kind: "gate", gate: "spec", approved: decision.approved, adultPresent: decision.adultPresent, reason: decision.reason });
    if (decision.approved) {
      await project.inputsGit.commitAll("Spécification validée par l'enfant");
      await project.inputsGit.tag(`spec-validee-${Date.now()}`);
      this.applyEvent(project, { type: "specApproved" });
      return;
    }
    const reasonId = decision.reason && decision.reason in SPEC_REJECTION_REASONS ? decision.reason : "other";
    this.workshops(project).spec.reopenSlotsFor(reasonId);
    rmSync(this.workshops(project).spec.clarificationsPath, { force: true });
    const label = SPEC_REJECTION_REASONS[reasonId]!.label;
    this.applyEvent(project, { type: "specRejected", reason: decision.detail ? `${label} : ${decision.detail}` : label });
  }

  /** Phase 3 : un message de l'enfant au Designer. */
  async designMessage(slug: string, text: string) {
    const project = this.store.open(slug);
    this.expectPhase(project, "designInterview");
    return this.exclusiveTurn(slug, () => this.workshops(project).design.message(text));
  }

  /** Fin de la phase 3 : jetons, design.md et maquettes, passage à la porte 2. */
  async designDraft(slug: string) {
    const project = this.store.open(slug);
    this.expectPhase(project, "designInterview");
    const { design } = this.workshops(project);
    return this.exclusiveTurn(slug, async () => {
      const sheet = design.files.readSheet(DESIGN_SLOTS);
      if (!isComplete(sheet, DESIGN_SLOTS)) {
        const missing = missingSlots(sheet, DESIGN_SLOTS).map((m) => ({ id: m.id, label: m.label }));
        return { ok: false as const, issues: [incompleteMessage(missing)], missing: missing.map((m) => m.label) };
      }
      const drafted = await design.draft();
      if (!drafted.ok) return { ...drafted, kidMessage: DRAFT_FAILED_MESSAGE };
      this.applyEvent(project, { type: "designReady" });
      return { ok: true as const };
    });
  }

  mockupPath(slug: string): string {
    return this.workshops(this.store.open(slug)).design.mockupPath;
  }

  /** Porte 2 : validation des maquettes. */
  async designGate(slug: string, decision: { approved: boolean; reason?: string; detail?: string; adultPresent: boolean }) {
    const project = this.store.open(slug);
    this.expectPhase(project, "designGate");
    project.journal({ kind: "gate", gate: "design", approved: decision.approved, adultPresent: decision.adultPresent, reason: decision.reason });
    if (decision.approved) {
      await project.inputsGit.commitAll("Design validé par l'enfant");
      this.applyEvent(project, { type: "designApproved" });
      return;
    }
    const reasonId = decision.reason && decision.reason in DESIGN_REJECTION_REASONS ? decision.reason : "other";
    this.workshops(project).design.reopenSlotsFor(reasonId);
    const label = DESIGN_REJECTION_REASONS[reasonId]!.label;
    this.applyEvent(project, { type: "designRejected", reason: decision.detail ? `${label} : ${decision.detail}` : label });
  }

  /** Phase 6 : sondage de l'enfant après avoir joué. */
  async feedbackSubmit(slug: string, survey: unknown) {
    const project = this.store.open(slug);
    this.openFeedback(project);
    return this.exclusiveTurn(slug, () => this.workshops(project).feedback.submit(survey));
  }

  /** Le sondage est ouvert dès que le jeu est prêt, sans attendre qu'une partie ait été lancée et fermée. */
  private openFeedback(project: Project): void {
    if (project.readMeta().state.phase === "playtest") this.applyEvent(project, { type: "playtestFinished" });
    this.expectPhase(project, "feedback");
  }

  /** Phase 6 : l'enfant coche les améliorations ; elles sont intégrées aux entrants puis fabriquées. */
  async feedbackChoose(slug: string, ids: string[], adultPresent: boolean) {
    const project = this.store.open(slug);
    // La boîte à idées permet de choisir sans avoir retesté.
    this.openFeedback(project);
    return this.exclusiveTurn(slug, async () => {
      project.journal({ kind: "gate", gate: "feedback", approved: true, adultPresent, chosen: ids });
      const { feedback } = this.workshops(project);
      this.applying.add(slug);
      try {
        const applied = await feedback.applyChoices(ids);
        if (!applied.ok) return applied;
        // Avant le changement d'itération : une boîte reprise d'un ancien projet se lit avec l'itération courante.
        feedback.markInProgress(ids);
        this.applyEvent(project, { type: "changesChosen", changes: applied.changes });
        writeFileSync(join(project.root, "retours", `changements-iteration-${project.readMeta().state.iteration}.json`), JSON.stringify(applied.changes, null, 2));
        return applied;
      } finally {
        this.applying.delete(slug);
      }
    });
  }

  /** Phase 6 : l'enfant supprime une idée de sa boîte. */
  feedbackForget(slug: string, id: string): void {
    // Une idée déjà partie vers la spécification ne peut plus être retirée.
    if (this.applying.has(slug)) throw new BusyError("J'ajoute tes idées à ton jeu : attends un petit moment.");
    this.workshopFilesOnly(this.store.open(slug)).feedback.forget(id);
  }

  readSnapshot(slug: string) {
    const project = this.store.open(slug);
    const meta = project.readMeta();
    const w = this.workshopFilesOnly(project);
    const specSheet = w.spec.files.readSheet(SPEC_SLOTS);
    const rawDesignSheet = w.design.files.readSheet(DESIGN_SLOTS);
    const designSheet = {
      ...rawDesignSheet,
      slots: Object.fromEntries(
        Object.entries(rawDesignSheet.slots).map(([id, slot]) => [id, { ...slot, display: displayDesignValue(id, slot.value) }]),
      ),
    };
    return {
      meta,
      specChat: w.spec.files.readHistory(meta.state.iteration),
      designChat: w.design.files.readHistory(meta.state.iteration),
      specSheet,
      designSheet,
      specProgress: this.specProgress.get(slug) ?? [],
      specComplete: isComplete(specSheet, SPEC_SLOTS),
      designComplete: isComplete(designSheet, DESIGN_SLOTS),
      finishLabels: { spec: SPEC_FINISH_LABEL, design: DESIGN_FINISH_LABEL },
      card: w.spec.readCard(),
      ideas: w.feedback.readIdeas(),
      ideasForLater: readFileSync(project.ideasForLaterPath, "utf8"),
      specReasons: SPEC_REJECTION_REASONS,
      designReasons: DESIGN_REJECTION_REASONS,
    };
  }

  /** Accès en lecture aux fichiers des ateliers, sans créer de client LLM. */
  private workshopFilesOnly(project: Project) {
    const guardian = new Guardian();
    const llm = this.llmFor(project);
    const spec = new SpecWorkshop({ project, llm, guardian, exampleSpecPath: EXAMPLE_SPEC_PATH });
    const design = new DesignWorkshop({ project, llm, guardian });
    return { spec, design, feedback: new FeedbackWorkshop({ project, llm, guardian, design }) };
  }

  /** Phase 5 : fabrique (ou améliore) le jeu, puis le construit pour la machine hôte. */
  async fabricate(slug: string, givenChanges?: string[]): Promise<FabricateResult> {
    const project = this.store.open(slug);
    const meta = project.readMeta();
    // Sans liste explicite, reprend les changements choisis par l'enfant pour cette itération.
    const changesPath = join(project.root, "retours", `changements-iteration-${meta.state.iteration}.json`);
    const changes = givenChanges ?? (existsSync(changesPath) ? (JSON.parse(readFileSync(changesPath, "utf8")) as string[]) : []);
    if (meta.state.phase !== "implementing") {
      throw new Error(`Le projet est en phase « ${meta.state.phase} » : la fabrication n'est possible qu'en phase « implementing ».`);
    }
    // Tout ce qui se passe pendant la fabrication est consigné dans le journal du projet :
    // messages de progression (avec détails techniques) et processus lancés.
    // Chaque fabrication a son propre contexte asynchrone : ses processus et ses messages vont à son seul journal.
    return this.fabricating.run(project, () =>
      this.recorder.withSink(
        (record) => project.journal({ ...record }),
        async () => {
          project.journal({ kind: "fabricationStarted", iteration: meta.state.iteration, changes });
          try {
            const result = await this.runFabrication(project, meta, changes);
            project.journal({ kind: "fabricationFinished", status: result.status });
            return result;
          } catch (error) {
            project.journal({ kind: "fabricationError", message: (error as Error).message });
            throw error;
          }
        },
      ),
    );
  }

  private async runFabrication(project: Project, meta: ProjectMeta, changes: string[]): Promise<FabricateResult> {
    // Refus avant tout travail : aucune sandbox ne pourrait être créée, et réessayer n'y changerait rien.
    const unreachable = this.unreachableProjectsDir();
    if (unreachable) {
      this.applyEvent(project, { type: "buildFailed", report: unreachable });
      this.bus.emitProgress({ type: "needsAdult", kidMessage: "Je ne peux pas fabriquer ton jeu ici. Appelle un adulte !", report: unreachable });
      return { status: "needsAdult", report: unreachable };
    }
    const llm = this.llmFor(project);
    const guardian = new Guardian({ llm });
    const initializer = new ProjectInitializer(this.runner, this.config.flutter.command);
    this.bus.emitProgress({ type: "info", kidMessage: "Je prépare l'atelier de ton jeu" });
    await initializer.initialize(project);

    const fabrication = new Fabrication(project, {
      config: this.config,
      sbx: this.sbx,
      agent: new OpencodeAgent(this.sbx, this.config),
      verifier: new SandboxVerifier(this.sbx, project.sourceGit, this.config.sandbox.verifyTimeoutMs),
      bus: this.bus,
      guardian,
      testReviewer: new LlmTestReviewer(llm),
      decisions: () => this.workshops(project).spec.readDecisions().filter((d) => !d.toReview),
      askChild: async (questions) => {
        const { spec } = this.workshops(project);
        // Projet créé à partir d'entrants de référence : il n'y a pas d'enfant à interroger.
        if (!isComplete(spec.files.readSheet(SPEC_SLOTS), SPEC_SLOTS)) return false;
        return spec.askFromBuild(questions.map(({ pointId, ...q }) => ({ ...q, source: `[fabrication P${pointId}] ${q.issue}` })));
      },
    });
    const plan = meta.state.iteration <= 1 ? initialPlan() : deltaPlan(changes, meta.state.iteration);

    const needsAdult = (report: string): FabricateResult => {
      this.applyEvent(project, { type: "buildFailed", report });
      return { status: "needsAdult", report };
    };
    /** Joue des étapes ; renvoie le résultat de la fabrication si elle doit s'arrêter là. */
    const runSteps = async (steps: PlanStep[]): Promise<FabricateResult | undefined> => {
      let outcome;
      try {
        outcome = await fabrication.runPlan(steps);
      } catch (error) {
        if (error instanceof GuardianUnavailableError) {
          project.journal({ kind: "paused", reason: error.message });
          return { status: "paused", reason: error.message };
        }
        throw error;
      }
      if (!outcome.ok && outcome.clarification) {
        this.applyEvent(project, { type: "clarificationNeeded" });
        this.bus.emitProgress({ type: "clarification", kidMessage: "J'ai une question sur les règles de ton jeu : réponds-moi dans la discussion !" });
        return { status: "clarification" };
      }
      return outcome.ok ? undefined : needsAdult(outcome.report);
    };

    const stopped = await runSteps(plan);
    if (stopped) return stopped;

    for (let repairs = 0; ; repairs++) {
      this.bus.emitProgress({ type: "building", kidMessage: "J'assemble ton jeu pour cet ordinateur" });
      const build = await new HostBuilder(this.runner, this.config.flutter.command).build(project, meta.state.iteration);
      if (!build.ok || !build.executable) return needsAdult(build.log);
      // L'enfant teste son jeu dans le navigateur : il n'est prêt qu'avec sa version web.
      this.bus.emitProgress({ type: "building", kidMessage: "Je prépare ton jeu pour que tu puisses le tester" });
      const web = await this.prepareWeb(meta.slug);
      if (web.ok) {
        this.applyEvent(project, { type: "buildSucceeded" });
        this.workshopFilesOnly(project).feedback.completeInProgress();
        this.bus.emitProgress({ type: "buildReady", path: build.executable });
        return { status: "ready", executable: build.executable };
      }
      if (!web.compileError || repairs >= MAX_WEB_REPAIRS) {
        this.bus.emitProgress({ type: "needsAdult", kidMessage: "Je n'arrive pas à préparer ton jeu pour le test. Appelle un adulte !", report: web.log });
        return needsAdult(web.log);
      }
      // Les contrôles des étapes ne compilent pas pour le navigateur : c'est ici que l'agent apprend l'erreur.
      const prefix = `web-fix-v${meta.state.iteration}-`;
      const done = project.readMeta().completedSteps.filter((id) => id.startsWith(prefix)).length;
      const repair = await runSteps([webFixStep(`${prefix}${done + 1}`, web.log)]);
      if (repair) return repair;
    }
  }

  /**
   * Construit la version web de la dernière version du jeu. Les demandes passent
   * l'une après l'autre, même pour des projets différents.
   */
  prepareWeb(slug: string): Promise<WebBuildResult> {
    const task = this.webQueue.then(() => this.buildWeb(slug));
    this.webQueue = task.catch(() => undefined);
    this.webTasks.set(slug, task);
    const forget = () => {
      if (this.webTasks.get(slug) === task) this.webTasks.delete(slug);
    };
    void task.then(forget, forget);
    return task;
  }

  /**
   * Reconstruit la version web d'un jeu prêt à tester quand elle manque ou date.
   * Une seule tentative par version et par lancement de juego.
   */
  ensureWeb(slug: string): void {
    const project = this.store.open(slug);
    const meta = project.readMeta();
    const last = meta.builds.at(-1);
    if (!last || !["playtest", "feedback"].includes(meta.state.phase) || this.isPreparingWeb(slug)) return;
    const key = `${slug}:${last.iteration}`;
    if (this.webAttempts.has(key) || this.webVersion(slug)?.latest) return;
    this.webAttempts.add(key);
    void this.prepareWeb(slug)
      .catch((error: Error) => project.journal({ kind: "webBuild", iteration: last.iteration, ok: false, log: error.message }))
      .finally(() => this.bus.emitProgress({ type: "webBuilt", slug }));
  }

  /** Espace parent : nouvel essai de construction de la version web après un échec. */
  retryWeb(slug: string): void {
    const last = this.store.open(slug).readMeta().builds.at(-1);
    if (last) this.webAttempts.delete(`${slug}:${last.iteration}`);
    this.ensureWeb(slug);
  }

  /** Sortie du dernier essai raté, tant que la version web de la dernière version manque. */
  webError(slug: string): string | undefined {
    const project = this.store.open(slug);
    const last = project.readMeta().builds.at(-1);
    if (!last || this.isPreparingWeb(slug) || this.webVersion(slug)?.latest) return undefined;
    const attempt = project
      .readJournal()
      .filter((e) => e.kind === "webBuild" && e.iteration === last.iteration)
      .at(-1);
    return attempt && !attempt.ok ? String(attempt.log ?? "") : undefined;
  }

  /** Vrai tant qu'une version web se construit pour ce projet (ou pour l'un des projets). */
  isPreparingWeb(slug?: string): boolean {
    return slug === undefined ? this.webTasks.size > 0 : this.webTasks.has(slug);
  }

  /** Attend la fin des versions web en cours pour ce projet. */
  async webSettled(slug: string): Promise<void> {
    await this.webTasks.get(slug)?.catch(() => undefined);
  }

  private async buildWeb(slug: string): Promise<WebBuildResult> {
    const project = this.store.open(slug);
    const last = project.readMeta().builds.at(-1);
    if (!last) throw new Error("Aucune version construite pour ce projet.");
    return new WebBuilder(this.runner, this.config.flutter.command).build(project, last.iteration, last.commit);
  }

  /** Dossier de la version web à servir, s'il existe. */
  webDir(slug: string): string | undefined {
    return this.webVersion(slug)?.dir;
  }

  /** Version web à servir ; `latest` est faux si elle est plus ancienne que le jeu. */
  webVersion(slug: string): { dir: string; iteration: number; latest: boolean } | undefined {
    if (!this.store.list().includes(slug)) return undefined;
    const project = this.store.open(slug);
    const found = webBuildDir(project);
    return found && { ...found, latest: found.iteration === project.readMeta().builds.at(-1)?.iteration };
  }

  /** Demande de l'enfant : un adulte devra choisir la cible et valider. */
  requestExport(slug: string): void {
    const project = this.store.open(slug);
    const { iteration } = this.validatedBuild(project);
    writeExportState(project, { ...readExportState(project), request: { iteration, at: new Date().toISOString() } });
    project.journal({ kind: "export", step: "demande", iteration });
    this.bus.emitProgress({ type: "export", slug });
  }

  /** Ce que l'enfant voit de l'emballage : jamais de raison technique. */
  exportKidState(slug: string): "none" | "requested" | "preparing" | "failed" | "ready" {
    const project = this.store.open(slug);
    const { request } = readExportState(project);
    if (this.isExporting(slug)) return "preparing";
    const records = Object.values(this.exportState(project).targets);
    if (request) return records.some((r) => r.status === "failed" && r.at >= request.at) ? "failed" : "requested";
    const iteration = project.readMeta().builds.at(-1)?.iteration;
    return records.some((r) => r.status === "ready" && r.iteration === iteration) ? "ready" : "none";
  }

  /** Espace parent : les quatre cibles, leur façon d'être construites et leur dernier emballage. */
  async exportOverview(slug: string): Promise<ExportOverview> {
    const project = this.store.open(slug);
    const meta = project.readMeta();
    const state = this.exportState(project);
    const exporter = this.exporter();
    const targets = await Promise.all(
      EXPORT_TARGETS.map(async (target) => {
        const record = state.targets[target];
        return {
          target,
          label: TARGET_LABELS[target],
          method: await exporter.method(target),
          record,
          guide: record?.status === "ready" ? installGuide(target, meta) : undefined,
        };
      }),
    );
    return { requested: Boolean(state.request), running: this.isExporting(slug), targets };
  }

  isExporting(slug?: string): boolean {
    return slug === undefined ? this.exporting.size > 0 : this.exporting.has(slug);
  }

  /**
   * Validation par un adulte : prépare l'archive de la version validée. Les
   * refus immédiats lèvent une erreur ; un échec de construction est consigné
   * dans l'état rendu. Les constructions passent l'une après l'autre.
   */
  exportGame(slug: string, target: unknown): Promise<ExportRecord> {
    if (!isExportTarget(target)) throw new Error("Cible inconnue : choisis linux, windows, macos ou android.");
    const project = this.store.open(slug);
    const build = this.validatedBuild(project);
    if (this.isExporting(slug)) throw new BusyError("Ce jeu est déjà en cours d'emballage.");
    const running: ExportRecord = { status: "running", iteration: build.iteration, at: new Date().toISOString() };
    const save = (record: ExportRecord, keepRequest: boolean) => {
      const state = readExportState(project);
      writeExportState(project, { request: keepRequest ? state.request : undefined, targets: { ...state.targets, [target]: record } });
    };
    const log = (step: string, extra: Record<string, unknown> = {}) => {
      project.journal({ kind: "export", step, target, iteration: build.iteration, ...extra });
      this.bus.emitProgress({ type: "export", slug });
    };
    this.exporting.add(slug);
    save(running, true);
    log("validation");
    const task = this.exportQueue.then(async (): Promise<ExportRecord> => {
      try {
        const file = await this.exporter().build(project, target, build.iteration, build.commit, (step) => log(step));
        const record: ExportRecord = { ...running, status: "ready", at: new Date().toISOString(), file };
        save(record, false);
        log("reussite", { file });
        return record;
      } catch (error) {
        const record: ExportRecord = { ...running, status: "failed", at: new Date().toISOString(), failure: this.failureOf(error) };
        save(record, true);
        log("echec", { reason: record.failure!.message, failure: record.failure!.kind, technical: record.failure!.technical });
        return record;
      } finally {
        this.exporting.delete(slug);
        this.bus.emitProgress({ type: "export", slug });
      }
    });
    this.exportQueue = task.catch(() => undefined);
    return task;
  }

  /** Archive prête à télécharger ; le téléchargement est journalisé. */
  exportDownload(slug: string, target: unknown): { path: string; file: string; guide: InstallGuide } {
    if (!isExportTarget(target)) throw new Error("Cible inconnue.");
    const project = this.store.open(slug);
    const record = readExportState(project).targets[target];
    const path = record?.status === "ready" && record.file ? archivePath(project, record.iteration, record.file) : undefined;
    if (!path || !existsSync(path)) throw new Error("Aucune archive prête pour cette cible.");
    project.journal({ kind: "export", step: "telechargement", target, iteration: record!.iteration });
    return { path, file: record!.file!, guide: installGuide(target, project.readMeta()) };
  }

  /** Seule une version jouée et validée (phases de test) peut être emballée. */
  private validatedBuild(project: Project): { iteration: number; commit: string } {
    const meta = project.readMeta();
    const last = meta.builds.at(-1);
    if (!last || !["playtest", "feedback"].includes(meta.state.phase)) throw new Error("Le jeu n'est pas prêt à être emporté.");
    return last;
  }

  /** Un emballage resté « en cours » après un arrêt de juego est présenté comme interrompu. */
  private exportState(project: Project): ExportState {
    const state = readExportState(project);
    if (this.isExporting(project.readMeta().slug)) return state;
    for (const record of Object.values(state.targets)) {
      if (record.status !== "running") continue;
      record.status = "failed";
      record.failure = { kind: "unknown", message: "La préparation a été interrompue : juego a été arrêté.", advice: "Relance la préparation.", technical: "" };
    }
    return state;
  }

  private exporter(): Exporter {
    return new Exporter(this.runner, {
      flutterCommand: this.config.flutter.command,
      host: this.options.exportHost ?? detectHostPlatform(),
      env: this.env,
      github: this.config.export.github,
      pollMs: this.options.exportPollMs,
    });
  }

  private failureOf(error: unknown): ExportFailure {
    const { repo: _repo, tokenEnv } = this.config.export.github;
    const token = this.env[tokenEnv];
    const scrub = (text: string) => (token ? text.replaceAll(token, "***") : text);
    if (error instanceof ExportError) return { kind: error.kind, message: error.message, advice: error.advice, technical: scrub(error.technical) };
    return { kind: "unknown", message: "La préparation a échoué.", advice: "Regarde le détail technique puis relance.", technical: scrub((error as Error).message) };
  }

  /** Lance la dernière version construite ; à la fermeture, juego passe au sondage. */
  async play(slug: string): Promise<{ exitCode: number; crashed: boolean }> {
    const project = this.store.open(slug);
    const meta = project.readMeta();
    const last = meta.builds.at(-1);
    if (!last) throw new Error("Aucune version construite pour ce projet.");
    const result = await new GameLauncher(this.runner).launch(project, last.path, last.platform);
    this.bus.emitProgress({ type: "gameClosed", exitCode: result.exitCode });
    if (project.readMeta().state.phase === "playtest") this.applyEvent(project, { type: "playtestFinished" });
    return { exitCode: result.exitCode, crashed: result.exitCode !== 0 };
  }

  /** Intervention d'un adulte après un blocage : reprise de la fabrication. */
  resumeAfterAdult(slug: string): void {
    this.applyEvent(this.store.open(slug), { type: "adultResolved" });
  }

  applyEvent(project: Project, event: FactoryEvent): void {
    const result = transition(project.readMeta().state, event);
    if (!result.ok) throw new Error(`Événement « ${result.error.event} » refusé en phase « ${result.error.phase} ».`);
    project.setState(result.state);
  }

  /**
   * Installation par l'adulte : les clés sont confiées au proxy de sbx comme
   * secrets limités au domaine du fournisseur, et seules ces destinations
   * sont ouvertes dans la politique réseau.
   */
  async installSandboxAccess(): Promise<string[]> {
    const done: string[] = [];
    const providerIds = new Set([this.config.llm.tiers.standard.provider, this.config.llm.tiers.frontier.provider]);
    for (const id of providerIds) {
      const provider = providerById(this.config, id);
      const key = this.env[provider.apiKeyEnv];
      if (!key) throw new Error(`La variable ${provider.apiKeyEnv} doit contenir la clé du fournisseur ${id}.`);
      const url = new URL(provider.baseUrl);
      await this.sbx.setCustomSecret(url.hostname, sandboxKeyEnv(provider), key);
      await this.sbx.allowNetwork(providerHost(provider));
      done.push(`${id} → ${providerHost(provider)}`);
    }
    for (const host of this.config.sandbox.extraAllowedHosts) {
      await this.sbx.allowNetwork(host);
      done.push(`supplémentaire → ${host}`);
    }
    return done;
  }

  /**
   * En mode clone, sbx recrée dans la VM le chemin de l'hôte : sous /root,
   * l'utilisateur de la VM ne peut pas l'écrire. Renvoie l'explication
   * destinée à l'adulte, ou rien si le dossier des projets convient.
   */
  private unreachableProjectsDir(): string | undefined {
    const { projectsDir } = this.config;
    let real = projectsDir;
    try {
      real = realpathSync(projectsDir);
    } catch {
      // Dossier pas encore créé : on garde le chemin configuré.
    }
    const root = this.options.rootHome ?? "/root";
    if (![projectsDir, real].some((p) => p === root || p.startsWith(`${root}/`))) return undefined;
    return (
      `Fabrication impossible : les projets sont rangés dans ${projectsDir}, sous ${root}, et la sandbox ne peut pas y copier le jeu (permission refusée). ` +
      `À faire par un adulte : arrêter juego, déplacer ce dossier hors de ${root} (par exemple /srv/juego/projets), ` +
      `indiquer le nouvel emplacement dans « projectsDir » (~/.juego/config.json), relancer juego puis reprendre la fabrication.`
    );
  }

  async doctor(): Promise<DoctorCheck[]> {
    const checks: DoctorCheck[] = [];
    const major = Number(process.versions.node.split(".")[0]);
    checks.push({ id: "node", ok: major >= 22, message: `Node.js ${process.versions.node}` });
    checks.push(await this.commandCheck("git", "git", ["--version"]));
    checks.push(await this.commandCheck("flutter", this.config.flutter.command, ["--version"]));
    try {
      const version = await this.sbx.version();
      const pinned = this.config.sandbox.pinnedSbxVersion;
      checks.push({
        id: "sbx",
        ok: !pinned || pinned === version,
        message: pinned && pinned !== version ? `sbx ${version} (version validée : ${pinned})` : `sbx ${version}`,
      });
      for (const c of await this.sbx.diagnose()) {
        const passed = ["ok", "pass", "passed", "skip", "skipped"].includes(c.status.toLowerCase());
        // Une version plus récente de sbx n'est pas une panne ; la version validée est suivie par le contrôle « sbx ».
        const ok = passed || (c.id === "binary-version" && c.status.toLowerCase() === "warn");
        checks.push({ id: `sbx:${c.id}`, ok, message: c.message ?? c.status });
        if (c.id === "global-network-policy" && !/^(skip|skipped)$/i.test(c.status)) {
          const denyAll = /deny-all/i.test(c.message ?? "");
          checks.push({
            id: "sbx:reseau-agent",
            ok: denyAll,
            message: denyAll
              ? "politique réseau globale : tout est bloqué sauf les destinations ouvertes par juego"
              : `politique réseau globale « ${c.message ?? "inconnue"} » : la sandbox de l'agent peut joindre d'autres sites que le fournisseur LLM (recommandé : sbx policy reset puis sbx policy init deny-all, avant « juego installer »)`,
          });
        }
      }
    } catch (error) {
      checks.push({ id: "sbx", ok: false, message: `sbx indisponible : ${(error as Error).message}` });
    }
    for (const provider of this.config.llm.providers) {
      checks.push({
        id: `cle:${provider.id}`,
        ok: Boolean(this.env[provider.apiKeyEnv]),
        message: this.env[provider.apiKeyEnv] ? `clé présente (${provider.apiKeyEnv})` : `variable ${provider.apiKeyEnv} absente`,
      });
    }
    const unreachable = this.unreachableProjectsDir();
    checks.push({
      id: "projets-hors-root",
      ok: !unreachable,
      message: unreachable ?? `dossier des projets : ${this.config.projectsDir}`,
    });
    const kit = resolveKit(this.config.sandbox.flutterKit);
    const kitIsLocal = kit.startsWith("/") || kit.startsWith(".");
    checks.push({ id: "kit", ok: !kitIsLocal || existsSync(kit), message: `kit Flutter : ${kit}` });
    checks.push({ id: "gabarit", ok: existsSync(TEMPLATE_DIR), message: `gabarit : ${TEMPLATE_DIR}` });
    checks.push(...(await this.hostToolchainChecks()));
    checks.push(...(await this.exportChecks()));
    return checks;
  }

  /** Seulement si GitHub est configuré pour l'emballage. */
  private async exportChecks(): Promise<DoctorCheck[]> {
    const { repo, tokenEnv } = this.config.export.github;
    if (!repo && !tokenEnv) return [];
    const gh = await this.commandCheck("emballage:gh", "gh", ["--version"]);
    const present = Boolean(repo && this.env[tokenEnv]);
    return [gh, { id: "emballage:github", ok: present, message: present ? repo : "dépôt ou variable du jeton GitHub absent" }];
  }

  /**
   * Outils nécessaires à `flutter build` pour la plateforme hôte ; sans eux
   * l'assemblage échoue en fin de fabrication et le projet passe en « needsAdult ».
   */
  private async hostToolchainChecks(): Promise<DoctorCheck[]> {
    const platform = detectHostPlatform();
    const tools: Array<[string, string, string[]]> =
      platform === "linux"
        ? [
            ["clang++", "clang++", ["--version"]],
            ["cmake", "cmake", ["--version"]],
            ["ninja", "ninja", ["--version"]],
            ["pkg-config", "pkg-config", ["--version"]],
            ["gtk3", "pkg-config", ["--modversion", "gtk+-3.0"]],
          ]
        : platform === "macos"
          ? [["xcode", "xcodebuild", ["-version"]]]
          : [];
    const checks: DoctorCheck[] = [];
    for (const [name, command, args] of tools) {
      const check = await this.commandCheck(`compilation:${name}`, command, args);
      checks.push(
        check.ok
          ? check
          : { ...check, message: `${check.message} — requis pour assembler le jeu sous ${platform} (voir « flutter doctor »)` },
      );
    }
    return checks;
  }

  /** Boîte à idées (phase 6), lisible dès que la version est prête. */
  feedbackProposals(slug: string) {
    const project = this.store.open(slug);
    if (project.readMeta().state.phase !== "playtest") this.expectPhase(project, "feedback");
    return this.workshops(project).feedback.readIdeas();
  }

  private async commandCheck(id: string, command: string, args: string[]): Promise<DoctorCheck> {
    try {
      const result = await this.runner.run(command, args, { timeoutMs: 60_000 });
      return { id, ok: result.exitCode === 0, message: (result.stdout || result.stderr).split("\n")[0]?.trim() ?? "" };
    } catch (error) {
      return { id, ok: false, message: `${command} introuvable (${(error as Error).message})` };
    }
  }
}

/** Les chemins de kit relatifs sont résolus depuis la racine de juego. */
function resolveKit(kit: string): string {
  if (!kit.startsWith(".")) return kit;
  return isAbsolute(kit) ? kit : resolve(join(TEMPLATE_DIR, "..", ".."), kit);
}
