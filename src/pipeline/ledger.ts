import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Project } from "../storage/projectStore.ts";
import { type Ambiguity, stripRepeatedPrefix } from "./testReviewer.ts";

export interface LedgerPoint {
  id: number;
  text: string;
  status: "open" | "fixed";
  /** Nombre de relectures qui ont relevé ce point. */
  seen: number;
  /** Règle ambiguë : question à poser à l'enfant. */
  question?: Ambiguity;
  /** Réponse de l'enfant : la question n'est jamais reposée. */
  answer?: string;
}

const TAG_RE = /\[P(\d+)\]/g;
const clean = (text: string) => stripRepeatedPrefix(text.replace(TAG_RE, "").trim()).trim();
const fold = (text: string) => clean(text).toLowerCase().replace(/\s+/g, " ");

const answeredText = (issue: string, answer: string) =>
  `La spécification a été précisée sur ce point : « ${issue} » (réponse de l'enfant : « ${answer} »). Relis-la et mets les tests en accord.`;

/** Numéros de cas ou d'exemples cités par une remarque. */
function caseNumbers(text: string): Set<string> {
  const groups = text.matchAll(/\b(?:cas|exemples?)\s*(?:n[°o]\s*)?(\d+(?:\s*(?:,|et)\s*\d+)*)/gi);
  return new Set([...groups].flatMap((m) => m[1]!.match(/\d+/g) ?? []));
}

/** Deux remarques qui citent des cas entièrement différents ne parlent pas du même point. */
function unrelated(a: string, b: string): boolean {
  const left = caseNumbers(a);
  const right = caseNumbers(b);
  return left.size > 0 && right.size > 0 && ![...left].some((n) => right.has(n));
}

/**
 * Registre des points de relecture d'une étape. Il survit aux essais et aux
 * reprises : un point corrigé reste connu et revérifié, comme les décisions de
 * la phase 1.
 */
export class PointLedger {
  private constructor(
    private readonly path: string,
    readonly points: LedgerPoint[],
  ) {}

  static load(project: Project, stepId: string): PointLedger {
    const path = join(project.root, "brouillons", `points-${stepId}.json`);
    return new PointLedger(path, existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as LedgerPoint[]) : []);
  }

  open(): LedgerPoint[] {
    return this.points.filter((p) => p.status === "open");
  }

  /** Points transmis au relecteur, repérés par « [P<n>] ». */
  tagged(status: LedgerPoint["status"]): string[] {
    return this.points.filter((p) => p.status === status).map((p) => `[P${p.id}] ${p.text}`);
  }

  /**
   * Intègre une relecture : un point repris reste ou redevient ouvert, avec sa
   * dernière formulation. Un point n'est corrigé que si le relecteur le déclare
   * tel (`fixed`) : son absence ne prouve rien. Renvoie le nombre de points
   * ouverts corrigés.
   */
  apply(issues: string[], ambiguities: Ambiguity[] = [], fixed: number[] = []): number {
    const wasOpen = new Set(this.open().map((p) => p.id));
    const reported = new Set<number>();
    for (const issue of issues) {
      const tag = Number([...issue.matchAll(TAG_RE)][0]?.[1]);
      const latest = clean(issue);
      // Un repère recopié sur une tout autre remarque ne doit pas écraser le point d'origine.
      let point =
        this.points.find((p) => p.id === tag && !unrelated(p.text, latest)) ?? this.points.find((p) => fold(p.text) === fold(issue));
      if (!point) {
        point = { id: Math.max(0, ...this.points.map((p) => p.id)) + 1, text: latest, status: "open", seen: 0 };
        this.points.push(point);
      } else if (latest !== "" && !latest.startsWith("La spécification a été précisée")) {
        point.text = point.answer === undefined ? latest : answeredText(latest, point.answer);
      }
      const ambiguity = ambiguities.find((a) => fold(a.issue) === fold(issue));
      if (ambiguity && point.answer === undefined) point.question = { ...ambiguity, issue: point.text };
      point.status = "open";
      if (!reported.has(point.id)) point.seen++;
      reported.add(point.id);
    }
    for (const point of this.points) if (fixed.includes(point.id) && !reported.has(point.id)) point.status = "fixed";
    this.save();
    return this.points.filter((p) => wasOpen.has(p.id) && p.status === "fixed").length;
  }

  /** Questions encore à poser à l'enfant. */
  unanswered(): Array<LedgerPoint & { question: Ambiguity }> {
    return this.open().filter((p): p is LedgerPoint & { question: Ambiguity } => p.question !== undefined && p.answer === undefined);
  }

  /** Les réponses de l'enfant transforment la question en correction des tests. */
  recordAnswers(answers: Array<{ id: number; answer: string }>): void {
    for (const { id, answer } of answers) {
      const point = this.points.find((p) => p.id === id);
      if (!point || point.answer !== undefined) continue;
      point.answer = answer;
      point.text = answeredText(point.text, answer);
      point.status = "open";
    }
    this.save();
  }

  remove(): void {
    rmSync(this.path, { force: true });
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, `${JSON.stringify(this.points, null, 2)}\n`);
  }
}
