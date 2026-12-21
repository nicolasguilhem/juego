import { z } from "zod";
import type { LlmClient } from "../llm/client.ts";

export interface TestReview {
  compliant: boolean;
  issues: string[];
  /** Exigences de la spécification que l'API de lib/core ne permet pas d'exprimer : informatif, jamais bloquant. */
  outOfScope: string[];
}

export interface ReviewContext {
  /** Fichiers de lib/core : l'API réellement exposée, seule base de ce que les tests du noyau peuvent vérifier. */
  coreApi?: Array<{ path: string; content: string }>;
}

export interface TestReviewer {
  review(specification: string, tests: Array<{ path: string; content: string }>, context?: ReviewContext): Promise<TestReview>;
}

/** Taille maximale du code de lib/core transmis au relecteur. */
export const MAX_CORE_API_CHARS = 24_000;

/** Nombre maximal de points relevés par le relecteur. */
export const MAX_ISSUES = 10;

/** Nombre maximal de points renvoyés à l'agent à chaque tentative : un retour court se corrige mieux. */
export const MAX_REVIEW_POINTS = 5;

/** Retour concis pour l'agent : les points les plus graves d'abord (ordre du relecteur). */
export function reviewFeedback(issues: string[]): string {
  const kept = issues.slice(0, MAX_REVIEW_POINTS).map((i) => `- ${i.length > 300 ? `${i.slice(0, 297)}...` : i}`);
  const rest = issues.length - kept.length;
  const more = rest > 0 ? `\n(Au moins ${rest} autre(s) point(s) seront relus ensuite ; traite d'abord ceux-ci.)` : "";
  return `Les tests ne correspondent pas à la spécification. Commence par ces points :\n${kept.join("\n")}${more}`;
}

const reviewSchema = z.object({
  compliant: z.boolean(),
  issues: z.array(z.string()),
  outOfScope: z.array(z.string()).default([]),
});

/**
 * Le Contrôleur de conformité relit les tests avant leur verrouillage : un
 * résultat attendu recopié de travers dans un test deviendrait sinon une règle
 * fausse gravée dans le marbre.
 */
export class LlmTestReviewer implements TestReviewer {
  constructor(private readonly llm: LlmClient) {}

  async review(specification: string, tests: Array<{ path: string; content: string }>, context: ReviewContext = {}): Promise<TestReview> {
    const testsText = tests.map((t) => `--- ${t.path}\n${t.content}`).join("\n\n");
    const coreApi = (context.coreApi ?? []).map((f) => `--- ${f.path}\n${f.content}`).join("\n\n").slice(0, MAX_CORE_API_CHARS);
    const raw = await this.llm.chatJson(
      "conformity",
      [
        {
          role: "system",
          content: `Tu es le Contrôleur de conformité de juego, une application. Tu compares des tests Dart du NOYAU (lib/core, règles pures) à une spécification.

PÉRIMÈTRE : tu ne relis que les tests du noyau, et seulement au regard de l'API réellement exposée par lib/core (section <noyau>). Une exigence de la spécification qui ne peut pas s'exprimer avec cette API relève d'une autre couche (enchaînement des étapes d'un parcours, interface, accessibilité, thèmes…) : elle n'est jamais un écart. Ne la mets pas dans "issues" ; range-la dans "outOfScope", en une phrase. Ignore les tests d'interface et de machine à états.

LISTE DE CONTRÔLE FIXE (rien d'autre) :
(A) Chaque exemple numéroté du « tableau de cas de test calculés à la main » qui relève du noyau a au moins un test.
(B) Le résultat attendu écrit dans chaque test est IDENTIQUE à celui de la spécification (valeurs, états obtenus, effets, résultat final).
(C) Chaque cas de la rubrique « Tests de validation et de génération » de la spécification, et chaque cas d'erreur de validation qu'elle décrit, a un test.
(D) Chaque propriété de la rubrique « Propriétés à vérifier systématiquement » de la spécification, si elle existe, a un test dont l'énoncé est conforme.

N'est PAS bloquant, ne le signale pas : un test qui couvre le cas mais avec moins d'assertions que tu n'en voudrais, une propriété générale que la spécification ne liste pas, un cas limite non listé par la spécification, le style.
Ne signale qu'un écart bloquant : (A) cas absent, (B) résultat attendu faux ou contredit, (C) validation absente, (D) propriété listée absente ou fausse. Un cas couvert par un test dont le résultat est correct est conforme.
Chaque point cite le numéro du cas ou la ligne de la rubrique, en une phrase, ${MAX_ISSUES} points au maximum, les plus graves d'abord.
Réponds en JSON : {"compliant": true|false, "issues": ["…"], "outOfScope": ["…"]}. compliant vaut true si et seulement si issues est vide.`,
        },
        { role: "user", content: `<specification>\n${specification}\n</specification>\n\n<noyau>\n${coreApi || "(aucun fichier dans lib/core)"}\n</noyau>\n\n<tests>\n${testsText}\n</tests>` },
      ],
      reviewSchema,
    );
    // Un « non conforme » sans motif reste bloquant ; « conforme » avec des points aussi.
    const issues = raw.issues.slice(0, MAX_ISSUES);
    if (!raw.compliant && issues.length === 0)
      issues.push("Le contrôleur juge les tests non conformes à la spécification sans préciser pourquoi : relis chaque exemple numéroté et chaque cas de validation.");
    return { compliant: issues.length === 0, issues, outOfScope: raw.outOfScope };
  }
}
