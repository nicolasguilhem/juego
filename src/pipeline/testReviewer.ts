import { z } from "zod";
import type { LlmClient } from "../llm/client.ts";

export interface TestReview {
  compliant: boolean;
  issues: string[];
}

export interface TestReviewer {
  review(specification: string, tests: Array<{ path: string; content: string }>): Promise<TestReview>;
}

const reviewSchema = z.object({
  compliant: z.boolean(),
  issues: z.array(z.string()),
});

/**
 * Le Contrôleur de conformité relit les tests avant leur verrouillage : un
 * résultat attendu recopié de travers dans un test deviendrait sinon une règle
 * fausse gravée dans le marbre.
 */
export class LlmTestReviewer implements TestReviewer {
  constructor(private readonly llm: LlmClient) {}

  async review(specification: string, tests: Array<{ path: string; content: string }>): Promise<TestReview> {
    const testsText = tests.map((t) => `--- ${t.path}\n${t.content}`).join("\n\n");
    const raw = await this.llm.chatJson(
      "conformity",
      [
        {
          role: "system",
          content: `Tu es le Contrôleur de conformité de juego, une application. Tu compares des tests Dart du NOYAU (lib/core, règles pures) à une spécification.

PÉRIMÈTRE : tu ne relis que les tests du noyau. Ignore entièrement, sans jamais les signaler : la machine à états de la partie (états, transitions, événements invalides, passage d'appareil, rejouer, quitter), les tests d'interface, l'accessibilité, le clavier, les thèmes. Ils sont testés dans d'autres étapes du plan. Les changements de joueur et les relances ne sont attendus que si l'API du noyau testé les expose ; sinon ne les réclame pas.

LISTE DE CONTRÔLE FIXE (rien d'autre) :
(A) Chaque exemple numéroté du « tableau de cas de test calculés à la main » qui relève du noyau a au moins un test.
(B) Le résultat attendu écrit dans chaque test est IDENTIQUE à celui de la spécification (positions, captures, effets, victoire).
(C) Chaque cas de la rubrique « Tests de validation et de génération » de la spécification a un test.

N'est PAS bloquant, ne le signale pas : un test qui couvre le cas mais avec moins d'assertions que tu n'en voudrais, une propriété générale non testée, un cas limite non listé par la spécification, le style.
Ne signale qu'un écart bloquant : (A) cas absent, (B) résultat attendu faux ou contredit, (C) validation absente. Un cas couvert par un test dont le résultat est correct est conforme.
Chaque point cite le numéro du cas ou la ligne de la rubrique, en une phrase, 6 points au maximum, les plus graves d'abord.
Réponds en JSON : {"compliant": true|false, "issues": ["…"]}. compliant vaut true si et seulement si issues est vide.`,
        },
        { role: "user", content: `<specification>\n${specification}\n</specification>\n\n<tests>\n${testsText}\n</tests>` },
      ],
      reviewSchema,
    );
    return { compliant: raw.issues.length === 0, issues: raw.issues.slice(0, 6) };
  }
}
