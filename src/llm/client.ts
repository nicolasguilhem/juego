import type { z } from "zod";

/** Schéma Zod dont seule la sortie (après valeurs par défaut) compte. */
export type OutputSchema<T> = z.ZodType<T, z.ZodTypeDef, unknown>;
import { type FactoryConfig, type Role, type Tier, providerById, tierForRole } from "../config.ts";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface Usage {
  promptTokens: number;
  completionTokens: number;
  /** Durée de la requête, en millisecondes. */
  durationMs?: number;
}

export interface ChatResult {
  content: string;
  usage: Usage;
  model: string;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export class LlmError extends Error {
  constructor(
    message: string,
    readonly retriable: boolean,
  ) {
    super(message);
  }
}

export class BudgetExceededError extends Error {
  constructor(readonly used: number, readonly limit: number) {
    super(`Budget de tokens dépassé (${used} / ${limit}). Un adulte peut l'augmenter dans l'espace parent.`);
  }
}

/** Comptabilise la consommation par projet, par rôle et par niveau. */
export class Budget {
  private readonly byRole = new Map<string, number>();
  private total = 0;

  constructor(
    readonly limit: number,
    initial = 0,
  ) {
    this.total = initial;
  }

  ensureAvailable(): void {
    if (this.total >= this.limit) throw new BudgetExceededError(this.total, this.limit);
  }

  record(role: string, usage: Usage): void {
    const tokens = usage.promptTokens + usage.completionTokens;
    this.total += tokens;
    this.byRole.set(role, (this.byRole.get(role) ?? 0) + tokens);
  }

  get used(): number {
    return this.total;
  }

  snapshot(): Record<string, number> {
    return Object.fromEntries(this.byRole);
  }
}

export interface LlmClientOptions {
  fetch?: FetchLike;
  env?: Record<string, string | undefined>;
  /** Appelé après chaque requête, pour le journal et l'espace parent. */
  onUsage?: (role: Role, tier: Tier, usage: Usage, meta: { model: string; provider: string }) => void;
}

/**
 * Client minimal pour /v1/chat/completions. Volontairement écrit à la main :
 * c'est ici que se logent les écarts entre fournisseurs « compatibles ».
 */
export class LlmClient {
  private readonly fetchImpl: FetchLike;
  private readonly env: Record<string, string | undefined>;

  constructor(
    private readonly config: FactoryConfig,
    readonly budget: Budget,
    private readonly options: LlmClientOptions = {},
  ) {
    this.fetchImpl = options.fetch ?? ((url, init) => fetch(url, init));
    this.env = options.env ?? process.env;
  }

  async chat(role: Role, messages: ChatMessage[], opts: { tier?: Tier; jsonMode?: boolean } = {}): Promise<ChatResult> {
    this.budget.ensureAvailable();
    const tier = opts.tier ?? tierForRole(this.config, role);
    const ref = this.config.llm.tiers[tier];
    const provider = providerById(this.config, ref.provider);
    const apiKey = this.env[provider.apiKeyEnv];
    if (!apiKey) throw new LlmError(`Clé absente : la variable ${provider.apiKeyEnv} n'est pas définie.`, false);

    const body: Record<string, unknown> = { model: ref.model, messages, stream: false };
    if (opts.jsonMode) body.response_format = { type: "json_object" };

    let response: Response;
    const startedAt = performance.now();
    try {
      response = await this.fetchImpl(`${provider.baseUrl.replace(/\/$/, "")}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.config.llm.requestTimeoutMs),
      });
    } catch (error) {
      throw new LlmError(`Fournisseur injoignable (${provider.id}) : ${(error as Error).message}`, true);
    }

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      // Certains fournisseurs refusent response_format : on réessaie sans.
      if (opts.jsonMode && response.status === 400 && /response_format/i.test(text)) {
        return this.chat(role, messages, { tier, jsonMode: false });
      }
      const retriable = response.status === 429 || response.status >= 500;
      throw new LlmError(`Erreur ${response.status} du fournisseur ${provider.id} : ${text.slice(0, 300)}`, retriable);
    }

    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string | null } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
      model?: string;
    };
    const content = data.choices?.[0]?.message?.content;
    if (typeof content !== "string") throw new LlmError("Réponse du fournisseur sans contenu texte.", true);
    const usage: Usage = {
      promptTokens: data.usage?.prompt_tokens ?? 0,
      completionTokens: data.usage?.completion_tokens ?? 0,
      durationMs: Math.round(performance.now() - startedAt),
    };
    const model = data.model ?? ref.model;
    this.budget.record(role, usage);
    this.options.onUsage?.(role, tier, usage, { model, provider: provider.id });
    return { content, usage, model };
  }

  /**
   * Demande une réponse JSON conforme à un schéma. En cas de JSON invalide,
   * l'erreur de validation est renvoyée au modèle, jusqu'à `maxAttempts` fois.
   */
  async chatJson<T>(
    role: Role,
    messages: ChatMessage[],
    schema: OutputSchema<T>,
    opts: { tier?: Tier; maxAttempts?: number } = {},
  ): Promise<T> {
    const maxAttempts = opts.maxAttempts ?? 3;
    const conversation: ChatMessage[] = [
      ...messages,
      {
        role: "system",
        content:
          "Réponds uniquement avec un objet JSON valide, sans texte avant ou après, sans bloc de code Markdown.",
      },
    ];
    let lastError = "";
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let result: ChatResult;
      try {
        result = await this.chat(role, conversation, { tier: opts.tier, jsonMode: true });
      } catch (error) {
        if (error instanceof LlmError && error.retriable && attempt < maxAttempts) {
          await delay(500 * 2 ** attempt);
          continue;
        }
        throw error;
      }
      const parsed = parseJsonLoose(result.content);
      if (parsed.ok) {
        const validated = schema.safeParse(parsed.value);
        if (validated.success) return validated.data;
        lastError = validated.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
      } else {
        lastError = parsed.error;
      }
      conversation.push(
        { role: "assistant", content: result.content },
        { role: "user", content: `Ta réponse n'est pas valide (${lastError}). Corrige-la et renvoie uniquement le JSON.` },
      );
    }
    throw new LlmError(`Réponse JSON invalide après ${maxAttempts} essais : ${lastError}`, false);
  }
}

export function parseJsonLoose(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  try {
    return { ok: true, value: JSON.parse(cleaned) };
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return { ok: true, value: JSON.parse(cleaned.slice(start, end + 1)) };
      } catch (error) {
        return { ok: false, error: `JSON illisible : ${(error as Error).message}` };
      }
    }
    return { ok: false, error: "aucun objet JSON trouvé" };
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
