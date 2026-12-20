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
    return this.llm.chatJson(
      "conformity",
      [
        {
          role: "system",
          content: `Tu es le Contrôleur de conformité de juego, une application. Tu compares des tests Dart aux exemples calculés à la main d'une spécification.
Vérifie : (1) chaque exemple du tableau de cas de test de la spécification a un test ; (2) chaque résultat attendu dans les tests est IDENTIQUE à celui de la spécification ; (3) chaque cas d'erreur de validation est testé.
Ne signale pas les questions de style. Réponds en JSON : {"compliant": true|false, "issues": ["…"]}.`,
        },
        { role: "user", content: `<specification>\n${specification}\n</specification>\n\n<tests>\n${testsText}\n</tests>` },
      ],
      reviewSchema,
    );
  }
}
