import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { type FactoryState, PHASES, initialState } from "../domain/factoryState.ts";
import { Git } from "../process/git.ts";
import type { CommandRunner } from "../process/runner.ts";

export const HOST_PLATFORMS = ["linux", "macos", "windows"] as const;
export type HostPlatform = (typeof HOST_PLATFORMS)[number];

export function detectHostPlatform(platform: NodeJS.Platform = process.platform): HostPlatform {
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  if (platform === "linux") return "linux";
  throw new Error(`Système non pris en charge par juego : ${platform}`);
}

const stateSchema = z.object({
  // Les jeux déclarés « terminés » par une ancienne version redeviennent améliorables.
  phase: z.preprocess((phase) => (phase === "done" ? "feedback" : phase), z.enum(PHASES)),
  revision: z.boolean(),
  lastReason: z.string().optional(),
  iteration: z.number().int().min(0),
  resumeAfterAdult: z.enum(PHASES).optional(),
});

const buildSchema = z.object({
  iteration: z.number().int(),
  platform: z.enum(HOST_PLATFORMS),
  path: z.string(),
  commit: z.string(),
  createdAt: z.string(),
});

export const projectMetaSchema = z.object({
  schemaVersion: z.literal(1),
  name: z.string(),
  slug: z.string(),
  dartPackage: z.string(),
  createdAt: z.string(),
  hostPlatform: z.enum(HOST_PLATFORMS),
  state: stateSchema,
  /** Écarts assumés par rapport à architecture-technique.md (exigence : toute déviation est signalée). */
  deviations: z.array(z.string()),
  /** Empreintes SHA-256 de l'architecture et de la spec figées pour l'itération courante. */
  inputs: z.object({ architectureSha256: z.string(), specificationSha256: z.string().optional() }),
  /** Fichiers verrouillés : chemin relatif à source/ → empreinte. */
  lockedFiles: z.record(z.string(), z.string()),
  /** Dossiers verrouillés : chemin relatif → empreinte de l'arborescence. */
  lockedDirs: z.record(z.string(), z.string()),
  /** Tests verrouillés jugés contraires à la spécification : un adulte peut les corriger. */
  contestedTests: z.array(z.string()).default([]),
  /** Dernière étape du plan validée pour l'itération courante. */
  completedSteps: z.array(z.string()),
  builds: z.array(buildSchema),
});

export type ProjectMeta = z.infer<typeof projectMetaSchema>;

export interface JournalEntry {
  at: string;
  kind: string;
  [key: string]: unknown;
}

/** Transforme un nom choisi par l'enfant en identifiant de dossier sûr. */
export function slugify(name: string): string {
  const slug = name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return slug === "" ? "mon-jeu" : slug;
}

const DART_RESERVED = new Set(["abstract", "class", "const", "flutter", "test", "dart", "core", "void", "null"]);

/** Nom de paquet Dart valide (snake_case, commence par une lettre). */
export function dartPackageName(slug: string): string {
  let name = slug.replace(/-/g, "_").replace(/[^a-z0-9_]/g, "");
  if (!/^[a-z]/.test(name)) name = `jeu_${name}`;
  if (DART_RESERVED.has(name)) name = `jeu_${name}`;
  return name;
}

export function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

/** Accès à un projet sur disque. */
export class Project {
  readonly sourceGit: Git;
  readonly inputsGit: Git;

  constructor(
    readonly root: string,
    runner: CommandRunner,
  ) {
    this.sourceGit = new Git(runner, this.sourceDir);
    this.inputsGit = new Git(runner, this.inputsDir);
  }

  get metaPath(): string {
    return join(this.root, "projet.json");
  }
  get inputsDir(): string {
    return join(this.root, "entrants");
  }
  get sourceDir(): string {
    return join(this.root, "source");
  }
  get buildsDir(): string {
    return join(this.root, "builds");
  }
  get journalPath(): string {
    return join(this.root, "journal", "evenements.jsonl");
  }
  get conversationsDir(): string {
    return join(this.root, "conversations");
  }
  get feedbackDir(): string {
    return join(this.root, "retours");
  }
  get architecturePath(): string {
    return join(this.inputsDir, "architecture-technique.md");
  }
  get specificationPath(): string {
    return join(this.inputsDir, "specification.md");
  }
  /** Meilleure version refusée de la spécification, gardée pour un adulte (hors dépôt des entrants). */
  get rejectedSpecificationPath(): string {
    return join(this.root, "brouillons", "specification-non-validee.md");
  }
  get designTokensPath(): string {
    return join(this.inputsDir, "design", "design-tokens.json");
  }
  get designNotesPath(): string {
    return join(this.inputsDir, "design", "design.md");
  }
  get ideasForLaterPath(): string {
    return join(this.inputsDir, "idees-plus-tard.md");
  }

  readMeta(): ProjectMeta {
    return projectMetaSchema.parse(JSON.parse(readFileSync(this.metaPath, "utf8")));
  }

  writeMeta(meta: ProjectMeta): void {
    writeFileSync(this.metaPath, `${JSON.stringify(projectMetaSchema.parse(meta), null, 2)}\n`);
  }

  updateMeta(update: (meta: ProjectMeta) => ProjectMeta): ProjectMeta {
    const next = update(this.readMeta());
    this.writeMeta(next);
    return next;
  }

  setState(state: FactoryState): void {
    this.updateMeta((m) => ({ ...m, state }));
    this.journal({ kind: "phase", phase: state.phase, iteration: state.iteration });
  }

  journal(entry: Omit<JournalEntry, "at">): void {
    appendFileSync(this.journalPath, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
  }

  readJournal(): JournalEntry[] {
    if (!existsSync(this.journalPath)) return [];
    return readFileSync(this.journalPath, "utf8")
      .split("\n")
      .filter((l) => l.trim() !== "")
      .map((l) => JSON.parse(l) as JournalEntry);
  }
}

export class ProjectStore {
  constructor(
    readonly projectsDir: string,
    private readonly runner: CommandRunner,
  ) {
    mkdirSync(projectsDir, { recursive: true });
  }

  list(): string[] {
    return readdirSync(this.projectsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && existsSync(join(this.projectsDir, d.name, "projet.json")))
      .map((d) => d.name)
      .sort();
  }

  /** Supprime définitivement un projet (action réservée au parent). */
  remove(slug: string): void {
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(slug)) throw new Error(`Identifiant de projet invalide : ${slug}`);
    this.open(slug);
    rmSync(join(this.projectsDir, slug), { recursive: true, force: true });
  }

  open(slug: string): Project {
    const root = join(this.projectsDir, slug);
    if (!existsSync(join(root, "projet.json"))) throw new Error(`Projet introuvable : ${slug}`);
    return new Project(root, this.runner);
  }

  /**
   * Crée l'arborescence d'un projet et fige l'architecture technique.
   * La spécification et le design peuvent être fournis directement (projet de
   * référence) ou produits plus tard par les phases 1 à 4.
   */
  async create(input: {
    name: string;
    architecturePath: string;
    specificationPath?: string;
    designTokensPath?: string;
    hostPlatform?: HostPlatform;
  }): Promise<Project> {
    let slug = slugify(input.name);
    let suffix = 2;
    while (existsSync(join(this.projectsDir, slug))) slug = `${slugify(input.name)}-${suffix++}`;
    const project = new Project(join(this.projectsDir, slug), this.runner);

    for (const dir of [
      project.root,
      project.inputsDir,
      join(project.inputsDir, "design", "maquettes"),
      join(project.inputsDir, "historique"),
      project.sourceDir,
      project.buildsDir,
      project.conversationsDir,
      project.feedbackDir,
      join(project.root, "journal"),
    ]) {
      mkdirSync(dir, { recursive: true });
    }

    copyFileSync(input.architecturePath, project.architecturePath);
    if (input.specificationPath) copyFileSync(input.specificationPath, project.specificationPath);
    if (input.designTokensPath) copyFileSync(input.designTokensPath, project.designTokensPath);
    writeFileSync(
      project.ideasForLaterPath,
      "# Idées pour plus tard\n\nCe que tu as demandé et que juego ne sait pas encore fabriquer. On le garde précieusement !\n",
    );

    const hostPlatform = input.hostPlatform ?? detectHostPlatform();
    const meta: ProjectMeta = {
      schemaVersion: 1,
      name: input.name,
      slug,
      dartPackage: dartPackageName(slug),
      createdAt: new Date().toISOString(),
      hostPlatform,
      state: initialState(),
      deviations: [
        `Build limité à la plateforme hôte (${hostPlatform}) en v1 ; les autres cibles de l'architecture (section 1) sont reportées. Le code de lib/ reste multiplateforme.`,
      ],
      inputs: {
        architectureSha256: sha256(readFileSync(project.architecturePath)),
        specificationSha256: input.specificationPath ? sha256(readFileSync(project.specificationPath)) : undefined,
      },
      lockedFiles: {},
      lockedDirs: {},
      contestedTests: [],
      completedSteps: [],
      builds: [],
    };
    project.writeMeta(meta);
    project.journal({ kind: "projectCreated", name: input.name, slug });

    await project.inputsGit.init();
    await project.inputsGit.commitAll("Entrants initiaux");
    await project.sourceGit.init();
    return project;
  }
}
