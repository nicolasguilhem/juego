import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Guardian } from "../guardrails/guardian.ts";
import type { LlmClient } from "../llm/client.ts";
import type { Project } from "../storage/projectStore.ts";
import { sha256 } from "../storage/projectStore.ts";
import { addIdeaForLater, archiveInput } from "./common.ts";
import { DESIGN_SLOTS, type DesignWorkshop } from "./designWorkshop.ts";
import { lintSpecification } from "./specLinter.ts";
import { exampleIssue, wrongExamples } from "./specWorkshop.ts";

export const surveySchema = z.object({
  /** De 1 (pas aimé) à 5 (adoré), choisi avec des smileys. */
  smiley: z.number().int().min(1).max(5),
  loved: z.string().max(1000).default(""),
  annoyed: z.string().max(1000).default(""),
  wish: z.string().max(1000).default(""),
  bug: z.string().max(1000).default(""),
});
export type Survey = z.infer<typeof surveySchema>;

export const PROPOSAL_KINDS = ["bug", "rule", "visual", "outOfScope"] as const;

const proposalsSchema = z.object({
  proposals: z
    .array(
      z.object({
        kind: z.enum(PROPOSAL_KINDS),
        /** Proposition formulée pour l'enfant. */
        kidText: z.string(),
        /** Changement précis à appliquer (spec, design ou correction). */
        change: z.string(),
        /** Pour « visual » : nouvelle valeur de case de style, parmi les choix fermés. */
        styleUpdate: z.object({ slot: z.string(), value: z.string() }).nullable().optional(),
      }),
    )
    .max(8),
});

export interface Proposal {
  id: string;
  kind: (typeof PROPOSAL_KINDS)[number];
  kidText: string;
  change: string;
  styleUpdate?: { slot: string; value: string } | null;
}

/** Montré à l'enfant quand ses idées n'ont pas pu être intégrées ; le détail reste dans le journal, pour l'adulte. */
const APPLY_FAILED = "Je n'arrive pas à ajouter cette idée pour l'instant. Essaie d'en cocher moins, raconte-la autrement, ou demande à un adulte.";

export type ApplyResult = { ok: true; changes: string[] } | { ok: false; kidMessage: string; issues: string[] };

export class FeedbackWorkshop {
  constructor(
    private readonly deps: { project: Project; llm: LlmClient; guardian: Guardian; design: DesignWorkshop },
  ) {}

  private proposalsPath(iteration: number): string {
    return join(this.deps.project.feedbackDir, `propositions-iteration-${iteration}.json`);
  }

  /**
   * Analyse le sondage : chaque texte passe par le Gardien, les traces du
   * dernier plantage sont jointes, l'Analyste trie en correction, règle,
   * visuel ou hors périmètre (rangé dans la boîte à idées).
   */
  async submit(raw: unknown): Promise<{ proposals: Proposal[]; ideasForLater: string[]; kidMessage?: string }> {
    const { project, llm, guardian } = this.deps;
    const survey = surveySchema.parse(raw);
    const iteration = project.readMeta().state.iteration;
    for (const text of [survey.loved, survey.annoyed, survey.wish, survey.bug].filter(Boolean)) {
      const verdict = await guardian.check(text, "kidMessage");
      if (verdict.decision !== "accept") {
        project.journal({ kind: "guardianStop", workshop: "retours", category: verdict.category, alertAdult: verdict.alertAdult ?? false, cause: verdict.error });
        return {
          proposals: [],
          ideasForLater: [],
          kidMessage:
            verdict.decision === "unavailable"
              ? "Je fais une petite pause, je reviens tout de suite. Réessaie dans un moment !"
              : (verdict.kidMessage ?? "Peux-tu le dire autrement ?"),
        };
      }
    }
    writeFileSync(join(project.feedbackDir, `sondage-iteration-${iteration}.json`), `${JSON.stringify(survey, null, 2)}\n`);

    // Seul un plantage de la version actuelle compte : ceux d'avant la dernière construction sont peut-être réparés.
    const journal = project.readJournal();
    const sinceBuild = journal.slice(journal.map((e) => e.kind).lastIndexOf("build") + 1);
    const crash = sinceBuild.filter((e) => e.kind === "gameClosed" && e.crashed).at(-1);
    const spec = readFileSync(project.specificationPath, "utf8");
    const result = await llm.chatJson("feedbackAnalyst", [
      {
        role: "system",
        content: `Tu es l'Analyste des retours de juego, une application qui fabrique des jeux pour enfants. À partir du sondage d'un enfant de 10 à 12 ans,
propose au plus 6 changements concrets. Classe chacun : "bug" (le jeu ne fait pas ce que dit la spécification), "rule" (changement de règle
ou de fonctionnalité), "visual" (couleurs, boutons, animations ; styleUpdate avec une case parmi ${DESIGN_SLOTS.map((s) => s.id).join(", ")}),
"outOfScope" (impossible : en ligne, sons, indices, temps réel, images…). kidText : une phrase simple pour l'enfant.
change : description précise pour l'équipe. Réponds en JSON : {"proposals": [{"kind", "kidText", "change", "styleUpdate"}]}`,
      },
      {
        role: "user",
        content: `<sondage>\n${JSON.stringify(survey)}\n</sondage>\n<specification>\n${spec}\n</specification>${crash ? `\n<plantage>\n${String(crash.stderrTail ?? "").slice(-3000)}\n</plantage>` : ""}`,
      },
    ], proposalsSchema);

    const outbound = await guardian.check(result.proposals.map((p) => p.kidText).join("\n"), "factoryOutput");
    if (outbound.decision !== "accept") return { proposals: [], ideasForLater: [], kidMessage: "Je réfléchis encore à tes idées, réessaie dans un instant." };

    const ideasForLater: string[] = [];
    const proposals: Proposal[] = [];
    result.proposals.forEach((p, index) => {
      if (p.kind === "outOfScope") {
        addIdeaForLater(project, p.kidText);
        ideasForLater.push(p.kidText);
      } else {
        proposals.push({ id: `p${index + 1}`, ...p });
      }
    });
    writeFileSync(this.proposalsPath(iteration), `${JSON.stringify(proposals, null, 2)}\n`);
    return { proposals, ideasForLater };
  }

  readProposals(): Proposal[] {
    const path = this.proposalsPath(this.deps.project.readMeta().state.iteration);
    return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Proposal[]) : [];
  }

  /**
   * Intègre les propositions cochées par l'enfant aux entrants (spécification
   * et design versionnés), puis renvoie la liste des changements pour le
   * plan d'amélioration de la phase 5.
   */
  async applyChoices(ids: string[]): Promise<ApplyResult> {
    const { project, llm } = this.deps;
    const chosen = this.readProposals().filter((p) => ids.includes(p.id));
    if (chosen.length === 0) return { ok: false, kidMessage: "Coche au moins une idée.", issues: ["Aucune proposition choisie."] };

    const rejected = (issues: string[]): ApplyResult => {
      project.journal({ kind: "feedbackRejected", issues });
      return { ok: false, kidMessage: APPLY_FAILED, issues };
    };
    // Écrite seulement quand tout a réussi : une règle refusée ne doit pas rester dans la spécification.
    let specification: string | undefined;
    const ruleChanges = chosen.filter((p) => p.kind === "rule");
    if (ruleChanges.length > 0) {
      const spec = readFileSync(project.specificationPath, "utf8");
      const system = "Intègre ces changements dans la spécification en gardant ses sections. La spécification est purement fonctionnelle : aucun bloc de code, aucun chemin de fichier, aucun nom de type, de fonction ou de variable ; si la spécification actuelle en contient, réécris-les en français (règles, listes, tableaux). Mets à jour le tableau de cas de test et la machine à états si nécessaire. « Décisions ouvertes » reste « - Aucune ». Réponds en JSON : {\"markdown\": \"...\"}";
      const schema = z.object({ markdown: z.string().min(200) });
      const base = [
        { role: "system" as const, content: system },
        { role: "user" as const, content: `<specification>\n${spec}\n</specification>\n<changements>\n${ruleChanges.map((c) => `- ${c.change}`).join("\n")}\n</changements>` },
      ];
      let updated = await llm.chatJson("specWriter", base, schema);
      // Mêmes contrôles qu'à la première rédaction : la forme, puis le recalcul des exemples.
      const check = async (markdown: string) => {
        const lint = lintSpecification(markdown).map((i) => i.detail);
        return lint.length > 0 ? lint : (await wrongExamples(llm, markdown)).map(exampleIssue);
      };
      let issues = await check(updated.markdown);
      for (let retry = 0; retry < 2 && issues.length > 0; retry++) {
        updated = await llm.chatJson("specWriter", [
          ...base,
          { role: "assistant" as const, content: JSON.stringify({ markdown: updated.markdown }) },
          { role: "user" as const, content: `Le contrôle automatique refuse cette version. Corrige tout et renvoie la spécification complète :\n${issues.map((i) => `- ${i}`).join("\n")}` },
        ], schema);
        issues = await check(updated.markdown);
      }
      if (issues.length > 0) return rejected(issues);
      specification = updated.markdown;
    }

    const visual = chosen.filter((p) => p.kind === "visual" && p.styleUpdate);
    if (visual.length > 0) {
      const files = this.deps.design.files;
      const sheet = files.readSheet(DESIGN_SLOTS);
      const previousSheet = structuredClone(sheet);
      for (const p of visual) {
        if (p.styleUpdate && sheet.slots[p.styleUpdate.slot]) sheet.slots[p.styleUpdate.slot] = { value: p.styleUpdate.value, status: "confirmed" };
      }
      files.writeSheet(sheet);
      let applied = false;
      try {
        const drafted = await this.deps.design.draft(specification);
        if (!drafted.ok) return rejected(drafted.issues);
        await this.deps.design.applyToSource();
        applied = true;
      } finally {
        // Sinon le style refusé reviendrait à la prochaine maquette, même décoché.
        if (!applied) files.writeSheet(previousSheet);
      }
    }

    if (specification !== undefined) {
      const markdown = specification;
      archiveInput(project, project.specificationPath, "specification");
      writeFileSync(project.specificationPath, markdown);
      project.updateMeta((m) => ({ ...m, inputs: { ...m.inputs, specificationSha256: sha256(markdown) } }));
    }

    await project.inputsGit.commitAll(`Retours de l'enfant intégrés (itération ${project.readMeta().state.iteration})`);
    const changes = chosen.map((p) => `[${p.kind}] ${p.change}`);
    project.journal({ kind: "feedbackApplied", changes });
    return { ok: true, changes };
  }
}
