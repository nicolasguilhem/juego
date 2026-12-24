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
  /** Choisie pour l'amélioration en cours : retirée quand la nouvelle version est prête. */
  inProgress?: boolean;
  /** Son intégration a échoué : cachée à l'Analyste, pour qu'il puisse la reproposer autrement. */
  refused?: boolean;
}

/** Les idées d'un jeu, conservées d'une version à l'autre. `next` numérote les suivantes. */
interface IdeaBox {
  next: number;
  ideas: Proposal[];
}

/** Deux formulations identiques à la casse et à la ponctuation près sont la même idée. */
const ideaKey = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export const MAX_CHOICES = 3;
const TOO_MANY = `Coche au maximum ${MAX_CHOICES} idées : les autres attendront le tour suivant.`;

const PAUSE = "Je fais une petite pause, je reviens tout de suite. Réessaie dans un moment !";

/** Montré à l'enfant quand ses idées n'ont pas pu être intégrées ; le détail reste dans le journal, pour l'adulte. */
function applyFailedMessage(blocking: Proposal[], chosen: Proposal[]): string {
  const names = blocking.map((p) => `« ${p.kidText} »`).join(", ");
  if (blocking.length > 1) return `Je n'arrive pas à ajouter une de ces idées : ${names}. Décoches-en une et réessaie, ou demande à un adulte.`;
  const advice = chosen.length > 1 ? "Décoche-la et réessaie" : "Raconte-la autrement";
  return `Je n'arrive pas à ajouter cette idée pour l'instant : ${names}. ${advice}, ou demande à un adulte.`;
}

/** Corrections accordées au Rédacteur, comptées à part pour la forme et pour les exemples. */
const RETRIES_PER_CHECK = 2;

export type ApplyResult = { ok: true; changes: string[] } | { ok: false; kidMessage: string; issues: string[] };

export class FeedbackWorkshop {
  constructor(
    private readonly deps: { project: Project; llm: LlmClient; guardian: Guardian; design: DesignWorkshop },
  ) {}

  private get boxPath(): string {
    return join(this.deps.project.feedbackDir, "boite-a-idees.json");
  }

  /** Sans boîte encore écrite, reprend les propositions d'un projet d'une version précédente de juego. */
  private readBox(): IdeaBox {
    if (existsSync(this.boxPath)) return JSON.parse(readFileSync(this.boxPath, "utf8")) as IdeaBox;
    const legacy = join(this.deps.project.feedbackDir, `propositions-iteration-${this.deps.project.readMeta().state.iteration}.json`);
    const old = existsSync(legacy) ? (JSON.parse(readFileSync(legacy, "utf8")) as Array<Proposal & { leftover?: boolean }>) : [];
    const ideas = old.map(({ leftover: _, ...p }) => p);
    return { next: Math.max(0, ...ideas.map((p) => Number(p.id.slice(1)) || 0)) + 1, ideas };
  }

  private writeBox(box: IdeaBox): void {
    writeFileSync(this.boxPath, `${JSON.stringify(box, null, 2)}\n`);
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
              ? PAUSE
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
    const known = this.readIdeas().filter((p) => !p.refused).map((p) => `- ${p.kidText}`).join("\n");
    const result = await llm.chatJson("feedbackAnalyst", [
      {
        role: "system",
        content: `Tu es l'Analyste des retours de juego, une application qui fabrique des jeux pour enfants. À partir du sondage d'un enfant de 10 à 12 ans,
propose au plus 6 changements concrets. Classe chacun : "bug" (le jeu ne fait pas ce que dit la spécification), "rule" (changement de règle
ou de fonctionnalité), "visual" (couleurs, boutons, animations ; styleUpdate avec une case parmi ${DESIGN_SLOTS.map((s) => s.id).join(", ")}),
"outOfScope" (impossible : en ligne, sons, indices, temps réel, images…). kidText : une phrase simple pour l'enfant.
change : description précise pour l'équipe. Ne repropose aucune des idées déjà dans la boîte à idées. Réponds en JSON : {"proposals": [{"kind", "kidText", "change", "styleUpdate"}]}`,
      },
      {
        role: "user",
        content: `<sondage>\n${JSON.stringify(survey)}\n</sondage>\n<specification>\n${spec}\n</specification>${known ? `\n<boite_a_idees>\n${known}\n</boite_a_idees>` : ""}${crash ? `\n<plantage>\n${String(crash.stderrTail ?? "").slice(-3000)}\n</plantage>` : ""}`,
      },
    ], proposalsSchema);

    const outbound = await guardian.check(result.proposals.map((p) => p.kidText).join("\n"), "factoryOutput");
    if (outbound.decision !== "accept") return { proposals: [], ideasForLater: [], kidMessage: "Je réfléchis encore à tes idées, réessaie dans un instant." };

    const ideasForLater: string[] = [];
    const found: Array<Omit<Proposal, "id">> = [];
    for (const p of result.proposals) {
      if (p.kind === "outOfScope") {
        addIdeaForLater(project, p.kidText);
        ideasForLater.push(p.kidText);
      } else {
        found.push(p);
      }
    }
    return { proposals: this.addIdeas(found), ideasForLater };
  }

  readIdeas(): Proposal[] {
    return this.readBox().ideas;
  }

  /** Ajoute à la boîte les idées qui n'y sont pas déjà, et les renvoie. */
  private addIdeas(found: Array<Omit<Proposal, "id">>): Proposal[] {
    const box = this.readBox();
    const known = new Set(box.ideas.filter((p) => !p.refused).map((p) => ideaKey(p.kidText)));
    const added: Proposal[] = [];
    for (const idea of found) {
      const key = ideaKey(idea.kidText);
      if (known.has(key)) continue;
      known.add(key);
      // Reproposée à l'identique, elle remplace celle qui avait été refusée.
      box.ideas = box.ideas.filter((p) => ideaKey(p.kidText) !== key);
      added.push({ ...idea, id: `p${box.next++}` });
    }
    box.ideas.push(...added);
    this.writeBox(box);
    return added;
  }

  /** L'enfant jette une idée. Refusé pour une idée en cours de fabrication. */
  forget(id: string): void {
    const box = this.readBox();
    if (box.ideas.some((p) => p.id === id && p.inProgress)) throw new Error("Cette idée est en train d'être ajoutée à ton jeu.");
    this.writeBox({ ...box, ideas: box.ideas.filter((p) => p.id !== id) });
  }

  markInProgress(ids: string[]): void {
    const box = this.readBox();
    this.writeBox({ ...box, ideas: box.ideas.map((p) => (ids.includes(p.id) ? { ...p, inProgress: true, refused: false } : p)) });
  }

  private markRefused(ids: string[]): void {
    const box = this.readBox();
    this.writeBox({ ...box, ideas: box.ideas.map((p) => (ids.includes(p.id) ? { ...p, refused: true } : p)) });
  }

  /** La nouvelle version est prête : les idées qu'elle contient quittent la boîte. */
  completeInProgress(): void {
    const box = this.readBox();
    if (box.ideas.some((p) => p.inProgress)) this.writeBox({ ...box, ideas: box.ideas.filter((p) => !p.inProgress) });
  }

  /**
   * Intègre les propositions cochées par l'enfant aux entrants (spécification
   * et design versionnés), puis renvoie la liste des changements pour le
   * plan d'amélioration de la phase 5.
   */
  async applyChoices(ids: string[]): Promise<ApplyResult> {
    const { project, llm } = this.deps;
    const chosen = this.readIdeas().filter((p) => ids.includes(p.id) && !p.inProgress);
    if (chosen.length === 0) return { ok: false, kidMessage: "Coche au moins une idée.", issues: ["Aucune proposition choisie."] };
    if (chosen.length > MAX_CHOICES) return { ok: false, kidMessage: TOO_MANY, issues: [TOO_MANY] };

    const rejected = (issues: string[], blocking: Proposal[]): ApplyResult => {
      project.journal({ kind: "feedbackRejected", issues, blocking: blocking.map((p) => p.id) });
      this.markRefused(blocking.map((p) => p.id));
      return { ok: false, kidMessage: applyFailedMessage(blocking, chosen), issues };
    };
    // Écrite seulement quand tout a réussi : une règle refusée ne doit pas rester dans la spécification.
    let specification: string | undefined;
    const ruleChanges = chosen.filter((p) => p.kind === "rule");
    if (ruleChanges.length > 0) {
      const spec = readFileSync(project.specificationPath, "utf8");
      const system = "Intègre ces changements dans la spécification en gardant ses sections. La spécification est purement fonctionnelle : aucun bloc de code, aucun chemin de fichier, aucun nom de type, de fonction ou de variable ; si la spécification actuelle en contient, réécris-les en français (règles, listes, tableaux). Mets à jour le tableau de cas de test et la machine à états si nécessaire. Le tableau des transitions garde l'événement « quit » (retour au menu) : « quit » est le nom officiel de cet événement, pas un nom de code, ne le traduis jamais. Pour le reste, ne modifie que ce que les changements demandent et laisse les autres passages identiques, mot pour mot. « Décisions ouvertes » reste « - Aucune ». Réponds en JSON : {\"markdown\": \"...\"}";
      const schema = z.object({ markdown: z.string().min(200) });
      const base = [
        { role: "system" as const, content: system },
        { role: "user" as const, content: `<specification>\n${spec}\n</specification>\n<changements>\n${ruleChanges.map((c) => `- ${c.change}`).join("\n")}\n</changements>` },
      ];
      let updated = await llm.chatJson("specWriter", base, schema);
      // Mêmes contrôles qu'à la première rédaction : la forme, puis le recalcul des exemples.
      const check = async (markdown: string) => {
        const lint = lintSpecification(markdown).map((i) => i.detail);
        if (lint.length > 0) return { kind: "form" as const, issues: lint };
        return { kind: "examples" as const, issues: (await wrongExamples(llm, markdown)).map(exampleIssue) };
      };
      const retries = { form: 0, examples: 0 };
      const reported = new Set<string>();
      for (let attempt = 1; ; attempt++) {
        const { kind, issues } = await check(updated.markdown);
        if (issues.length === 0) break;
        project.journal({ kind: "feedbackDraftRefused", attempt, check: kind, issues });
        if (retries[kind] === RETRIES_PER_CHECK) {
          // Gardée pour l'adulte : sans elle, la cause d'un refus ne se retrouve pas.
          writeFileSync(join(project.feedbackDir, `specification-refusee-iteration-${project.readMeta().state.iteration}.md`), updated.markdown);
          return rejected(issues, ruleChanges);
        }
        retries[kind]++;
        const earlier = [...reported].filter((i) => !issues.includes(i));
        const reminder = earlier.length > 0 ? `\nDéfauts signalés sur les versions précédentes, à ne pas réintroduire :\n${earlier.map((i) => `- ${i}`).join("\n")}` : "";
        for (const issue of issues) reported.add(issue);
        updated = await llm.chatJson("specWriter", [
          ...base,
          { role: "assistant" as const, content: JSON.stringify({ markdown: updated.markdown }) },
          { role: "user" as const, content: `Le contrôle automatique refuse cette version. Corrige tout et renvoie la spécification complète :\n${issues.map((i) => `- ${i}`).join("\n")}${reminder}` },
        ], schema);
      }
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
        if (!drafted.ok) {
          if (!drafted.unavailable) return rejected(drafted.issues, visual);
          // Panne passagère : aucune idée n'est en cause.
          project.journal({ kind: "guardianStop", workshop: "retours", cause: drafted.issues.join(", ") });
          return { ok: false, kidMessage: PAUSE, issues: drafted.issues };
        }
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
