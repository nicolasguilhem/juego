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
   * Intègre une relecture complète : un point repris reste ou redevient ouvert,
   * un point absent est corrigé. Renvoie le nombre de points ouverts corrigés.
   */
  apply(issues: string[], ambiguities: Ambiguity[] = []): number {
    const wasOpen = new Set(this.open().map((p) => p.id));
    const reported = new Set<number>();
    for (const issue of issues) {
      const tag = Number([...issue.matchAll(TAG_RE)][0]?.[1]);
      let point = this.points.find((p) => p.id === tag) ?? this.points.find((p) => fold(p.text) === fold(issue));
      if (!point) {
        point = { id: Math.max(0, ...this.points.map((p) => p.id)) + 1, text: clean(issue), status: "open", seen: 0 };
        this.points.push(point);
      }
      const ambiguity = ambiguities.find((a) => fold(a.issue) === fold(issue));
      if (ambiguity && point.answer === undefined) point.question = { ...ambiguity, issue: point.text };
      point.status = "open";
      if (!reported.has(point.id)) point.seen++;
      reported.add(point.id);
    }
    for (const point of this.points) if (!reported.has(point.id)) point.status = "fixed";
    this.save();
    return [...wasOpen].filter((id) => !reported.has(id)).length;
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
      point.text = `La spécification a été précisée sur ce point : « ${point.text} » (réponse de l'enfant : « ${answer} »). Relis-la et mets les tests en accord.`;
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
