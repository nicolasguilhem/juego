import type { FactoryConfig, ProviderConfig, Tier } from "../config.ts";
import { providerById } from "../config.ts";
import type { Sbx } from "../sandbox/sbx.ts";

/** Événement normalisé émis par l'agent pendant une tâche. */
export type AgentEvent =
  | { kind: "text"; text: string }
  | { kind: "tool"; tool: string; target?: string; status?: string }
  | { kind: "step"; tokensIn: number; tokensOut: number; cost?: number }
  | { kind: "error"; message: string };

export interface AgentTaskResult {
  exitCode: number;
  timedOut: boolean;
  events: AgentEvent[];
  tokens: number;
  tokensIn?: number;
  tokensOut?: number;
  /** Durée de l'exécution de l'agent, en millisecondes. */
  durationMs?: number;
  /** Modèle demandé à l'agent (fournisseur/modèle). */
  model?: string;
  /** Dernier texte produit par l'agent (son compte rendu). */
  summary: string;
}

/** Interface commune à tous les agents de code (OpenCode aujourd'hui, Copilot CLI demain). */
export interface CodingAgent {
  /** Prépare la sandbox : configuration de l'agent, consignes et entrants. */
  prepare(sandbox: string, files: { agentsMd: string; inputs: Record<string, string> }): Promise<void>;
  run(sandbox: string, prompt: string, tier: Tier, onEvent?: (e: AgentEvent) => void): Promise<AgentTaskResult>;
}

/** Nom de la variable factice de clé, remplacée par le proxy de l'hôte. */
export function sandboxKeyEnv(provider: ProviderConfig): string {
  return `JUEGO_LLM_KEY_${provider.id.toUpperCase().replace(/-/g, "_")}`;
}

/** Destination « hôte:port » d'un fournisseur, telle que l'attend la politique réseau de sbx. */
export function providerHost(provider: ProviderConfig): string {
  const url = new URL(provider.baseUrl);
  return `${url.hostname}:${url.port || (url.protocol === "https:" ? "443" : "80")}`;
}

/** Fournisseurs que l'agent de code peut appeler (niveaux standard et frontier). */
function agentProviderIds(config: FactoryConfig): string[] {
  return [...new Set([config.llm.tiers.standard.provider, config.llm.tiers.frontier.provider])];
}

/** Seules destinations que la sandbox de l'agent a le droit de joindre. */
export function agentAllowedHosts(config: FactoryConfig): string[] {
  const providers = agentProviderIds(config).map((id) => providerHost(providerById(config, id)));
  return [...new Set([...providers, ...config.sandbox.extraAllowedHosts])];
}

/**
 * Configuration OpenCode générée par juego et écrite dans le répertoire
 * utilisateur de la sandbox (jamais dans le dépôt du jeu). Aucun outil web,
 * aucun serveur MCP, aucun partage de session.
 */
export function buildOpencodeConfig(config: FactoryConfig): Record<string, unknown> {
  const providers: Record<string, unknown> = {};
  for (const tier of ["standard", "frontier"] as const) {
    const ref = config.llm.tiers[tier];
    const provider = providerById(config, ref.provider);
    const entry = (providers[provider.id] ??= {
      npm: "@ai-sdk/openai-compatible",
      name: provider.id,
      options: { baseURL: provider.baseUrl, apiKey: `{env:${sandboxKeyEnv(provider)}}` },
      models: {},
    }) as { models: Record<string, { name: string }> };
    entry.models[ref.model] = { name: ref.model };
  }
  const frontier = config.llm.tiers.frontier;
  return {
    $schema: "https://opencode.ai/config.json",
    provider: providers,
    model: `${frontier.provider}/${frontier.model}`,
    permission: { edit: "allow", bash: "allow", webfetch: "deny" },
    tools: { webfetch: false },
    mcp: {},
    share: "disabled",
    autoupdate: false,
  };
}

export function modelForTier(config: FactoryConfig, tier: Tier): string {
  const ref = config.llm.tiers[tier];
  return `${ref.provider}/${ref.model}`;
}

/**
 * Lit une ligne du flux NDJSON de `opencode run --format json`. Le schéma
 * varie selon les versions : la lecture est volontairement tolérante.
 */
export function parseOpencodeLine(line: string): AgentEvent | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return undefined;
  let data: Record<string, any>;
  try {
    data = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  const part = (data.part ?? {}) as Record<string, any>;
  const type = String(data.type ?? part.type ?? "");
  if (type === "text" && typeof (part.text ?? data.text) === "string") return { kind: "text", text: part.text ?? data.text };
  if (type === "tool_use" || type === "tool" || part.type === "tool") {
    const input = (part.state?.input ?? part.input ?? {}) as Record<string, unknown>;
    const target = (input.filePath ?? input.path ?? input.command ?? input.pattern) as string | undefined;
    return { kind: "tool", tool: String(part.tool ?? data.tool ?? "outil"), target, status: part.state?.status };
  }
  if (type === "step_finish" || type === "step-finish") {
    const tokens = (part.tokens ?? data.tokens ?? {}) as Record<string, number>;
    return { kind: "step", tokensIn: Number(tokens.input ?? 0), tokensOut: Number(tokens.output ?? 0), cost: part.cost ?? data.cost };
  }
  if (type === "error") return { kind: "error", message: String(data.error?.message ?? data.message ?? "erreur inconnue") };
  return undefined;
}

export class OpencodeAgent implements CodingAgent {
  constructor(
    private readonly sbx: Sbx,
    private readonly config: FactoryConfig,
  ) {}

  async prepare(sandbox: string, files: { agentsMd: string; inputs: Record<string, string> }): Promise<void> {
    await this.sbx.writeHomeFile(sandbox, ".config/opencode/opencode.json", JSON.stringify(buildOpencodeConfig(this.config), null, 2));
    await this.sbx.writeHomeFile(sandbox, ".config/opencode/AGENTS.md", files.agentsMd);
    for (const [name, content] of Object.entries(files.inputs)) {
      await this.sbx.writeHomeFile(sandbox, `juego/entrants/${name}`, content);
    }
  }

  async run(sandbox: string, prompt: string, tier: Tier, onEvent?: (e: AgentEvent) => void): Promise<AgentTaskResult> {
    const events: AgentEvent[] = [];
    let tokensIn = 0;
    let tokensOut = 0;
    const startedAt = performance.now();
    const result = await this.sbx.exec(
      sandbox,
      // Le kit de sbx définit OPENROUTER_API_KEY : OpenCode interrogerait alors OpenRouter.
      ["env", "-u", "OPENROUTER_API_KEY", this.config.sandbox.opencodeCommand, "run", "--format", "json", "--auto", "-m", modelForTier(this.config, tier), prompt],
      {
        timeoutMs: this.config.sandbox.agentTimeoutMs,
        onStdoutLine: (line) => {
          const event = parseOpencodeLine(line);
          if (!event) return;
          events.push(event);
          if (event.kind === "step") {
            tokensIn += event.tokensIn;
            tokensOut += event.tokensOut;
          }
          onEvent?.(event);
        },
      },
    );
    const texts = events.filter((e): e is Extract<AgentEvent, { kind: "text" }> => e.kind === "text");
    return {
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      events,
      tokens: tokensIn + tokensOut,
      tokensIn,
      tokensOut,
      durationMs: Math.round(performance.now() - startedAt),
      model: modelForTier(this.config, tier),
      summary: texts.at(-1)?.text ?? "",
    };
  }
}
