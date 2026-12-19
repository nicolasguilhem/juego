import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";

const storedSchema = z.object({
  version: z.literal(1),
  salt: z.string(),
  hash: z.string(),
  /** Paramètres de scrypt, conservés pour pouvoir les durcir plus tard. */
  n: z.number().int(),
});

export const MIN_CODE_LENGTH = 4;
export const MAX_CODE_LENGTH = 64;
const SCRYPT_N = 16384;
const KEY_LENGTH = 32;

export function defaultParentCodePath(): string {
  return process.env.JUEGO_CODE_PARENT ?? join(homedir(), ".juego", "parent.json");
}

export interface ParentAuthOptions {
  /** Durée d'inactivité après laquelle l'espace parent se verrouille. */
  idleMs?: number;
  /** Nombre d'erreurs consécutives avant un blocage temporaire. */
  maxFailures?: number;
  /** Durée du blocage, doublée à chaque nouvelle série d'erreurs. */
  lockMs?: number;
  now?: () => number;
}

export class ParentAuthError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 401 | 403 | 429,
  ) {
    super(message);
  }
}

function derive(code: string, salt: Buffer, n: number): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(code.normalize("NFKC"), salt, KEY_LENGTH, { N: n }, (error, key) => (error ? reject(error) : resolve(key))),
  );
}

/**
 * Code parent. Seul un hachage salé (scrypt) est écrit sur le disque. Les
 * sessions vivent en mémoire : relancer juego verrouille l'espace parent.
 */
export class ParentAuth {
  private readonly idleMs: number;
  private readonly maxFailures: number;
  private readonly baseLockMs: number;
  private readonly now: () => number;
  private readonly sessions = new Map<string, number>();
  private failures = 0;
  private lockedUntil = 0;
  private lockLevel = 0;

  constructor(
    readonly path: string = defaultParentCodePath(),
    options: ParentAuthOptions = {},
  ) {
    this.idleMs = options.idleMs ?? 10 * 60_000;
    this.maxFailures = options.maxFailures ?? 5;
    this.baseLockMs = options.lockMs ?? 30_000;
    this.now = options.now ?? Date.now;
  }

  isSet(): boolean {
    return existsSync(this.path);
  }

  /** Définit le code au premier lancement. Pour le changer, il faut connaître l'ancien : voir `change`. */
  async setInitial(code: string): Promise<string> {
    if (this.isSet()) throw new ParentAuthError("Un code parent existe déjà.", 403);
    await this.store(code);
    return this.openSession();
  }

  async change(oldCode: string, newCode: string): Promise<void> {
    await this.verify(oldCode);
    await this.store(newCode);
    this.sessions.clear();
  }

  /** Vérifie le code et ouvre une session. */
  async login(code: string): Promise<string> {
    if (!this.isSet()) throw new ParentAuthError("Le code parent n'est pas encore choisi.", 400);
    await this.verify(code);
    return this.openSession();
  }

  logout(session: string | undefined): void {
    if (session) this.sessions.delete(session);
  }

  /** Vrai si la session existe et n'a pas dépassé l'inactivité ; la prolonge alors. */
  isValid(session: string | undefined): boolean {
    if (!session) return false;
    const lastSeen = this.sessions.get(session);
    if (lastSeen === undefined) return false;
    if (this.now() - lastSeen > this.idleMs) {
      this.sessions.delete(session);
      return false;
    }
    this.sessions.set(session, this.now());
    return true;
  }

  private openSession(): string {
    const session = randomBytes(24).toString("hex");
    this.sessions.set(session, this.now());
    return session;
  }

  private async verify(code: string): Promise<void> {
    const remaining = this.lockedUntil - this.now();
    if (remaining > 0) {
      throw new ParentAuthError(`Trop d'essais. Réessaie dans ${Math.ceil(remaining / 1000)} secondes.`, 429);
    }
    const stored = storedSchema.parse(JSON.parse(readFileSync(this.path, "utf8")));
    const expected = Buffer.from(stored.hash, "hex");
    const actual = await derive(code, Buffer.from(stored.salt, "hex"), stored.n);
    if (actual.length === expected.length && timingSafeEqual(actual, expected)) {
      this.failures = 0;
      this.lockLevel = 0;
      return;
    }
    this.failures += 1;
    if (this.failures >= this.maxFailures) {
      this.lockedUntil = this.now() + this.baseLockMs * 2 ** this.lockLevel;
      this.lockLevel += 1;
      this.failures = 0;
    }
    throw new ParentAuthError("Code incorrect.", 401);
  }

  private async store(code: string): Promise<void> {
    if (code.length < MIN_CODE_LENGTH || code.length > MAX_CODE_LENGTH) {
      throw new ParentAuthError(`Le code doit faire entre ${MIN_CODE_LENGTH} et ${MAX_CODE_LENGTH} caractères.`, 400);
    }
    const salt = randomBytes(16);
    const hash = await derive(code, salt, SCRYPT_N);
    mkdirSync(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.tmp`;
    writeFileSync(temporary, `${JSON.stringify({ version: 1, salt: salt.toString("hex"), hash: hash.toString("hex"), n: SCRYPT_N })}\n`, { mode: 0o600 });
    renameSync(temporary, this.path);
  }
}
