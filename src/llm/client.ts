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
    readonly status?: number,
  ) {
    super(message);
  }
}

/** Attentes successives après un 429 : les quotas des fournisseurs se comptent à la minute. */
const RATE_LIMIT_DELAYS_MS = [5_000, 10_000, 20_000, 40_000, 60_000];
/** Au-delà, un en-tête Retry-After est ramené à cette durée pour ne pas bloquer l'interface. */
const MAX_RETRY_AFTER_MS = 90_000;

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
  /** Appelé avant chaque nouvelle attente après un 429. */
  onRetry?: (role: Role, info: { attempt: number; delayMs: number; cause: string }) => void;
  /** Appelé quand un appel échoue définitivement, avec sa cause. */
  onError?: (role: Role, cause: string) => void;
  /** Injectable pour les tests. */
  sleep?: (ms: number) => Promise<void>;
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
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.request(role, messages, opts);
      } catch (error) {
        const fallback = RATE_LIMIT_DELAYS_MS[attempt - 1];
        if (error instanceof RateLimitError && fallback !== undefined) {
          // Retry-After ne peut qu'allonger l'attente prévue, jamais la raccourcir.
          const delayMs = Math.max(fallback, Math.min(error.retryAfterMs ?? 0, MAX_RETRY_AFTER_MS));
          this.options.onRetry?.(role, { attempt, delayMs, cause: error.message });
          await this.sleep(delayMs);
          continue;
        }
        this.options.onError?.(role, (error as Error).message);
        throw error;
      }
    }
  }

  private sleep(ms: number): Promise<void> {
    return this.options.sleep ? this.options.sleep(ms) : delay(ms);
  }

  private async request(role: Role, messages: ChatMessage[], opts: { tier?: Tier; jsonMode?: boolean }): Promise<ChatResult> {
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
        return this.request(role, messages, { tier, jsonMode: false });
      }
      const retriable = response.status === 429 || response.status >= 500;
      const message = `Erreur ${response.status} du fournisseur ${provider.id} : ${text.slice(0, 300)}`;
      if (response.status === 429) throw new RateLimitError(message, parseRetryAfter(response.headers.get("retry-after")));
      throw new LlmError(message, retriable, response.status);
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
        // Les 429 ont déjà épuisé leurs attentes dans chat().
        if (error instanceof LlmError && error.retriable && error.status !== 429 && attempt < maxAttempts) {
          await this.sleep(500 * 2 ** attempt);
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
    const cause = `Réponse JSON invalide après ${maxAttempts} essais : ${lastError}`;
    this.options.onError?.(role, cause);
    throw new LlmError(cause, false);
  }
}

class RateLimitError extends LlmError {
  constructor(
    message: string,
    readonly retryAfterMs: number | undefined,
  ) {
    super(message, true, 429);
  }
}

/** En-tête Retry-After en secondes ; la forme « date » est ignorée. */
function parseRetryAfter(value: string | null): number | undefined {
  const seconds = Number(value ?? "");
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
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
