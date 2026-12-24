import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";

/** Un fournisseur compatible avec l'API OpenAI (Chat Completions). */
const providerSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]*$/, "identifiant en minuscules, chiffres et tirets"),
  /** URL de base, se terminant en général par /v1. */
  baseUrl: z.string().url(),
  /** Variable d'environnement de l'hôte qui contient la clé (jamais stockée en clair dans ce fichier). */
  apiKeyEnv: z.string().min(1),
});

const modelRefSchema = z.object({ provider: z.string(), model: z.string() });

export const TIERS = ["light", "standard", "frontier"] as const;
export type Tier = (typeof TIERS)[number];

/** Rôles de juego et niveau de modèle par défaut de chacun. */
export const ROLE_TIERS = {
  interviewer: "light",
  kidSummary: "light",
  feedbackTranslator: "light",
  specWriter: "standard",
  designer: "standard",
  feedbackAnalyst: "standard",
  guardian: "standard",
  developerFix: "standard",
  conformity: "frontier",
  developer: "frontier",
  testCaseOracle: "frontier",
} as const satisfies Record<string, Tier>;
export type Role = keyof typeof ROLE_TIERS;

export const configSchema = z.object({
  version: z.literal(1),
  projectsDir: z.string().default(join(homedir(), "Juego", "projets")),
  llm: z.object({
    providers: z.array(providerSchema).min(1),
    tiers: z.object({ light: modelRefSchema, standard: modelRefSchema, frontier: modelRefSchema }),
    /** Remplacements ponctuels du niveau d'un rôle. */
    roleOverrides: z.record(z.string(), z.enum(TIERS)).default({}),
    /** Plafond de tokens par projet, tous rôles confondus (hors agent de code). */
    maxTokensPerProject: z.number().int().positive().default(2_000_000),
    requestTimeoutMs: z.number().int().positive().default(120_000),
  }),
  sandbox: z.object({
    sbxCommand: z.string().default("sbx"),
    /** Version de sbx validée avec juego ; une autre version déclenche un avertissement. */
    pinnedSbxVersion: z.string().optional(),
    /** Référence du kit Flutter (chemin local ou image publiée). */
    flutterKit: z.string().default("./kit/juego-flutter"),
    agentWorkload: z.string().default("opencode"),
    verifyWorkload: z.string().default("shell"),
    opencodeCommand: z.string().default("opencode"),
    /**
     * Destinations réseau supplémentaires de la sandbox agent. OpenCode installe
     * le paquet du fournisseur « openai-compatible » depuis npm au premier lancement :
     * le registre npm reste autorisé tant que le kit ne le pré-installe pas.
     */
    extraAllowedHosts: z.array(z.string()).default(["registry.npmjs.org:443"]),
    agentTimeoutMs: z.number().int().positive().default(45 * 60_000),
    verifyTimeoutMs: z.number().int().positive().default(20 * 60_000),
  }),
  flutter: z.object({ command: z.string().default("flutter") }).default({}),
  /** Emballage des jeux : dépôt GitHub privé pour les cibles impossibles à construire ici (facultatif). */
  export: z
    .object({
      github: z
        .object({
          repo: z.string().default(""),
          /** Variable d'environnement qui contient le jeton GitHub. */
          tokenEnv: z.string().default(""),
        })
        .default({}),
    })
    .default({}),
  pipeline: z
    .object({
      maxAttemptsPerStep: z.number().int().min(1).max(10).default(4),
      /** Essais pour ajouter les seuls tests manquants avant de compter un échec ; 0 pour désactiver. */
      maxCoverageAttempts: z.number().int().min(0).max(5).default(2),
      /** Nombre d'échecs au niveau standard avant de passer au frontier pour une correction. */
      escalateAfter: z.number().int().min(1).default(1),
      /** Nouvelles tentatives automatiques après une erreur d'infrastructure (sbx, git…), distinctes des refus des contrôles. */
      maxInfraRetries: z.number().int().min(0).max(10).default(3),
      /** Délai avant la première nouvelle tentative ; doublé à chaque fois. */
      infraRetryDelayMs: z.number().int().min(0).default(5000),
    })
    .default({}),
});

export type FactoryConfig = z.infer<typeof configSchema>;
export type ProviderConfig = z.infer<typeof providerSchema>;

export function defaultConfigPath(): string {
  return process.env.JUEGO_CONFIG ?? join(homedir(), ".juego", "config.json");
}

export function loadConfig(path = defaultConfigPath()): FactoryConfig {
  if (!existsSync(path)) {
    throw new Error(
      `Configuration introuvable : ${path}. Un adulte doit lancer « juego installer » (voir docs/installation.md).`,
    );
  }
  return parseConfig(JSON.parse(readFileSync(path, "utf8")));
}

export function parseConfig(raw: unknown): FactoryConfig {
  const config = configSchema.parse(raw);
  if (config.projectsDir.startsWith("~")) config.projectsDir = join(homedir(), config.projectsDir.slice(1));
  const ids = new Set(config.llm.providers.map((p) => p.id));
  for (const tier of TIERS) {
    const ref = config.llm.tiers[tier];
    if (!ids.has(ref.provider)) throw new Error(`Le niveau « ${tier} » référence un fournisseur inconnu : ${ref.provider}`);
  }
  return config;
}

export function tierForRole(config: FactoryConfig, role: Role): Tier {
  return (config.llm.roleOverrides[role] as Tier | undefined) ?? ROLE_TIERS[role];
}

export function providerById(config: FactoryConfig, id: string): ProviderConfig {
  const provider = config.llm.providers.find((p) => p.id === id);
  if (!provider) throw new Error(`Fournisseur inconnu : ${id}`);
  return provider;
}

/** Valide puis écrit la configuration telle que saisie (les « ~ » restent lisibles). Aucune clé n'y figure. */
export function saveConfig(raw: unknown, path = defaultConfigPath()): FactoryConfig {
  const config = parseConfig(raw);
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(raw, null, 2)}\n`);
  renameSync(temporary, path);
  return config;
}

/** Lit le fichier de configuration brut, ou null s'il n'existe pas encore. */
export function readRawConfig(path = defaultConfigPath()): unknown | null {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
}
