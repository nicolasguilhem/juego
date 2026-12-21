import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Guardian } from "../guardrails/guardian.ts";
import type { LlmClient } from "../llm/client.ts";
import type { Project } from "../storage/projectStore.ts";
import { sha256 } from "../storage/projectStore.ts";
import { SPEC_FINISH_LABEL, type SlotDefinition, type TurnResult, WorkshopFiles, archiveInput, interviewTurn, sheetToText } from "./common.ts";
import { lintSpecification } from "./specLinter.ts";

/** Refus du linter pouvant être réparés sans consommer le budget de tentatives de fond. */
const MAX_LINT_REPAIRS = 4;

/** Cases de la fiche du jeu, dérivées de la section 15 de l'architecture. */
export const SPEC_SLOTS: SlotDefinition[] = [
  { id: "idea", label: "Mon idée", hint: "le type de jeu en une phrase, adapté au périmètre (tirée du premier message de l'enfant)", required: true, implicit: true },
  { id: "goal", label: "Le but", hint: "ce que le joueur cherche à faire", required: true },
  { id: "turn", label: "Comment on joue", hint: "le déroulement d'un tour, les actions possibles", required: true },
  { id: "win", label: "Je gagne si…", hint: "condition de victoire précise", required: true },
  { id: "lose", label: "Je perds si…", hint: "condition de défaite précise (ou fin de partie)", required: true },
  { id: "modes", label: "Les façons de jouer", hint: "solo contre l'ordinateur et/ou à deux sur le même appareil", required: true },
  { id: "levels", label: "Les niveaux", hint: "au moins Facile et Normal, avec ce qui change", required: true },
  { id: "hidden", label: "Le secret", hint: "information cachée éventuelle (ou « aucune ») et quand elle est révélée", required: true },
  { id: "board", label: "Le plateau", hint: "ce qu'on voit à l'écran : plateau, pièces dessinées, commandes", required: true },
  { id: "examples", label: "Des exemples", hint: "2 ou 3 situations concrètes avec le résultat attendu, validées par l'enfant", required: true },
];

/** Catalogue d'alternatives écrit à la main, fourni à l'interviewer (il ne les improvise pas). */
export const ALTERNATIVES_CATALOG = `- Course en temps réel → course au dé ou au tour par tour sur un circuit en cases.
- Jeu comme Minecraft (3D, construction libre) → jeu de construction ou de puzzle sur une grille.
- Jouer en ligne avec ses copains → à deux sur le même appareil, chacun son tour.
- Photos, images de personnages connus → personnages et objets dessinés avec des formes.
- Tir, combat → bataille navale, lancer de bulles au tour par tour, duel de cartes magiques.
- Gagner de l'argent, acheter des choses → gagner des étoiles ou des trophées dans la partie.
- Sons, musique, indices → pas dans cette version : on les note dans la boîte à idées pour plus tard.
- Physique (rebonds, gravité) → déplacements case par case.`;

export function specInterviewPrompt(revisionReason?: string): string {
  return `Tu es l'Interviewer de juego, une application qui aide un enfant de 10 à 12 ans à inventer un jeu vidéo.
Ton but : remplir la fiche du jeu avec lui, une question à la fois, en phrases courtes, chaleureuses et simples.

Périmètre technique (non négociable) : jeu 2D, tour par tour ou à événements simples, sans temps réel ni physique, sans
images (tout est dessiné avec des formes), hors ligne, sur un seul appareil, de 1 à 2 joueurs. Pas de sons ni d'indices
dans cette version. Couleurs : palette accessible avec une forme par couleur (orange-cercle, bleu ciel-carré,
vert-triangle, jaune-losange, bleu-étoile, vermillon-croix, violet-hexagone, gris-cœur).

Si une idée sort du périmètre, ne dis jamais simplement non : explique en une phrase et propose une alternative
proche tirée de ce catalogue, puis demande laquelle il préfère :
${ALTERNATIVES_CATALOG}
Range toute demande différée (sons, indices, en ligne…) dans ideaForLater.

Règles :
- Pose UNE question à la fois, propose 2 à 4 réponses courtes dans quickReplies.
- L'idée de départ (case idea) se prend UNE seule fois, dans le premier message de l'enfant : remplis-la tout de suite
  avec ses mots (adaptés au périmètre), puis ne la redemande JAMAIS et ne demande jamais à l'enfant de la reformuler
  ou de la répéter. Tout ce qu'il a déjà dit est connu : ne repose jamais une question dont la réponse est dans la conversation.
- Quand l'enfant dit quelque chose d'utile, mets la case à jour (status "proposed") et reformule-la UNE fois en
  demandant confirmation. Dès qu'il répond oui (ou clique sur une réponse positive), passe la case à "confirmed" et
  PASSE À LA SUIVANTE : ne redemande jamais une confirmation déjà donnée, ne reformule pas deux fois la même règle.
  Si l'enfant donne directement une règle claire et complète, tu peux la passer à "confirmed" sans question de plus.
- Reste sur les cases de la fiche : n'invente pas de nouvelles questions (nombre de cases, couleurs des cases, détails
  déjà tranchés). Si une réponse contredit une case déjà confirmée, dis-le gentiment et demande laquelle garder.
- Les valeurs de cases doivent contenir le fond (règles, chiffres, exemples concrets), jamais un simple résumé vague.
- Ne cite jamais les noms internes des cases (idea, board, hidden…) : parle de « ta fiche », du « plateau », du « secret ».
- Pour la case examples, propose des situations concrètes (« si je fais X, il se passe Y ») et fais-les valider.
- Lève tous les doutes : ne laisse aucune case floue. Ne demande jamais de nom réel, d'âge, d'école ou d'adresse.
- Ne parle jamais de technique (Flutter, code, fichiers).
${revisionReason ? `\nL'enfant a refusé la version précédente de son jeu. Motif : « ${revisionReason} ». Commence par lui demander ce qu'il veut changer à ce sujet.` : ""}
Réponds en JSON : {"reply": "...", "quickReplies": ["..."], "slotUpdates": [{"slot": "...", "value": "...", "status": "proposed|confirmed"}], "ideaForLater": null}`;
}

const kidCardSchema = z.object({
  title: z.string(),
  goal: z.string(),
  howToPlay: z.array(z.string()).min(1).max(6),
  win: z.string(),
  lose: z.string(),
  levels: z.array(z.string()).min(2),
  examples: z.array(z.object({ question: z.string(), answer: z.string() })).min(1).max(4),
});
export type KidCard = z.infer<typeof kidCardSchema>;

const conformitySchema = z.object({ compliant: z.boolean(), issues: z.array(z.string()) });
const oracleSchema = z.object({
  examples: z.array(z.object({ id: z.string(), expectedInSpec: z.string(), recomputed: z.string(), matches: z.boolean() })),
});

/** Motifs de refus proposés à l'enfant à la porte, et cases à rouvrir pour chacun. */
export const SPEC_REJECTION_REASONS: Record<string, { label: string; slots: string[] }> = {
  rules: { label: "Les règles", slots: ["turn", "examples"] },
  win: { label: "La façon de gagner ou de perdre", slots: ["win", "lose"] },
  levels: { label: "Les niveaux", slots: ["levels"] },
  players: { label: "Le nombre de joueurs", slots: ["modes", "hidden"] },
  board: { label: "Ce qu'on voit à l'écran", slots: ["board"] },
  other: { label: "Autre chose", slots: [] },
};

export interface SpecWorkshopDeps {
  project: Project;
  llm: LlmClient;
  guardian: Guardian;
  /** Exemple de spécification de référence (few-shot), par défaut celle du Mastermind. */
  exampleSpecPath: string;
}

export class SpecWorkshop {
  readonly files: WorkshopFiles;

  constructor(private readonly deps: SpecWorkshopDeps) {
    this.files = new WorkshopFiles(deps.project, "fiche-jeu");
  }

  get cardPath(): string {
    return join(this.deps.project.inputsDir, "carte-identite.json");
  }

  message(kidText: string): Promise<TurnResult> {
    const state = this.deps.project.readMeta().state;
    return interviewTurn(
      {
        project: this.deps.project,
        llm: this.deps.llm,
        guardian: this.deps.guardian,
        files: this.files,
        slots: SPEC_SLOTS,
        finishLabel: SPEC_FINISH_LABEL,
        role: "interviewer",
        systemPrompt: specInterviewPrompt(state.revision ? state.lastReason : undefined),
        iteration: state.iteration,
      },
      kidText,
    );
  }

  /**
   * Rédige la spécification depuis la fiche, puis la soumet au linter, au
   * double calcul des exemples, au Contrôleur de conformité et au Gardien.
   *
   * - Dès la deuxième tentative, le Rédacteur reçoit sa version précédente et
   *   ne corrige que les points signalés : les corrections s'accumulent.
   * - Les refus du linter (mécaniques, peu coûteux) ne consomment pas le budget
   *   `maxAttempts`, réservé aux refus de fond (exemples, conformité, Gardien) ;
   *   ils sont limités à `MAX_LINT_REPAIRS` au total.
   * - Si le budget est épuisé, la version la plus avancée est gardée dans
   *   `brouillons/` pour un adulte (`kept: true`).
   */
  async draft(maxAttempts = 4, seed?: { markdown: string; issues: string[]; rank?: number }): Promise<{ ok: true; specification: string } | { ok: false; issues: string[]; kept: boolean }> {
    const { project, llm } = this.deps;
    const sheet = this.files.readSheet(SPEC_SLOTS);
    const architecture = readFileSync(project.architecturePath, "utf8");
    const example = readFileSync(this.deps.exampleSpecPath, "utf8");
    const GENERIC_FEEDBACK = "Aucune remarque précise n'a été conservée : relis la version et corrige tout ce qui contredit l'architecture, la structure de l'exemple ou la fiche.";
    let previous = seed?.markdown ?? "";
    let feedback = seed ? (seed.issues.length > 0 ? seed.issues.join("\n") : GENERIC_FEEDBACK) : "";
    // Le brouillon déjà gardé reste la référence : une tentative moins avancée ne l'écrase pas.
    const baseline = seed ?? this.rejectedDraft();
    let best: { markdown: string; issues: string[]; rank: number } | undefined = baseline
      ? { markdown: baseline.markdown, issues: baseline.issues, rank: baseline.rank ?? 0 }
      : undefined;
    const baselineBest = best;
    let substantive = 0;
    let lintRepairs = 0;
    for (let attempt = 1; substantive < maxAttempts; attempt++) {
      const result = await llm.chatJson("specWriter", [
        {
          role: "system",
          content: `Tu es le Rédacteur de spécifications de juego, une application. Tu écris la spécification fonctionnelle d'un jeu en français,
au format Markdown, en suivant EXACTEMENT la structure de l'exemple fourni (mêmes sections de niveau 2) et la section 15 de l'architecture.
La spécification ne répète pas l'architecture : elle s'y réfère.
ELLE EST PUREMENT FONCTIONNELLE : aucun bloc de code, aucun nom de type, de classe, de fonction, de fichier ou de dossier, aucune signature, aucun chemin de dossier. Le code n'est écrit que plus tard, à la fabrication. Décris en français les règles, les données du jeu (ce qu'elles contiennent, leurs bornes), les états et leurs transitions (tableau Depuis | Événement | Vers avec un événement quit), les écrans et les cas de test. Le « modèle de domaine » est une description en langage naturel, pas du code. Pas de section de plan d'implémentation.
Obligatoire : tableau de cas de test calculés à la main, tableau de transitions avec quit, au moins deux niveaux (Facile, Normal),
couleurs uniquement de la palette Okabe-Ito, section « Décisions ouvertes » contenant seulement « - Aucune ».
Les sections hors « Hors périmètre » ne mentionnent jamais les sons, la musique, les indices, les images ni le réseau :
si la fiche n'en parle pas, n'en parle pas non plus (n'écris pas « pas de sons » dans les règles ou les écrans).
Si une version précédente t'est fournie, corrige UNIQUEMENT les points signalés et laisse tout le reste identique, mot pour mot ; en corrigeant, ne casse pas ce qui était juste. Réponds toujours avec le document complet, en JSON : {"markdown": "..."}`,
        },
        {
          role: "user",
          content: `<architecture>\n${architecture}\n</architecture>\n\n<exemple>\n${example}\n</exemple>\n\n<fiche_validee_par_l_enfant>\n${sheetToText(sheet, SPEC_SLOTS)}\n</fiche_validee_par_l_enfant>${
            previous ? `\n\n<version_precedente>\n${previous}\n</version_precedente>\n\nCette version a été refusée pour les raisons suivantes :\n${feedback}` : ""
          }`,
        },
      ], z.object({ markdown: z.string().min(200) }));
      const markdown = result.markdown;

      // Rang d'avancement : 0 linter, 1 exemples, 2 conformité, 3 Gardien.
      let rank = 0;
      let issues = lintSpecification(markdown).map((i) => `[${i.code}] ${i.detail}`);
      if (issues.length === 0) {
        rank = 1;
        issues = await this.oracleIssues(markdown);
      }
      if (issues.length === 0) {
        rank = 2;
        const conformity = await llm.chatJson("conformity", [
          { role: "system", content: "Tu es le Contrôleur de conformité. La spécification est FONCTIONNELLE : elle ne contient pas de code et n'a pas à en contenir. Vérifie seulement que les règles du jeu sont complètes, non contradictoires et sans ambiguïté pour un joueur (cas limites, tours sans coup possible, fin de partie), que le périmètre défini par l'architecture est respecté (2D, tour par tour ou à événements simples, hors ligne, sur un seul appareil), que les informations cachées sont protégées en mode deux joueurs, et que l'accessibilité est prévue. Ne juge JAMAIS la compilation, les types, le nommage, l'immutabilité, les couches ou la structure du code : ce sont des sujets de fabrication, pas de spécification. Ne signale que les problèmes qui changeraient le comportement du jeu. Réponds en JSON : {\"compliant\": true|false, \"issues\": [\"…\"]}" },
          { role: "user", content: `<architecture>\n${architecture}\n</architecture>\n\n<specification>\n${markdown}\n</specification>` },
        ], conformitySchema);
        if (!conformity.compliant) issues = conformity.issues.map((i) => `[conformité] ${i}`);
      }
      if (issues.length === 0) {
        rank = 3;
        const verdict = await this.deps.guardian.check(markdown, "factoryOutput");
        if (verdict.decision === "unavailable") {
          // La spec a passé tous les autres contrôles : on la garde pour une relance.
          const unavailable = ["Gardien indisponible : réessayer plus tard."];
          this.keepDraft({ markdown, issues: unavailable, rank });
          return { ok: false, issues: unavailable, kept: true };
        }
        if (verdict.decision !== "accept") issues = [`[gardien] ${verdict.category ?? ""} ${verdict.alternative ?? ""}`];
      }
      if (issues.length === 0) {
        archiveInput(project, project.specificationPath, "specification");
        writeFileSync(project.specificationPath, markdown.endsWith("\n") ? markdown : `${markdown}\n`);
        project.updateMeta((m) => ({ ...m, inputs: { ...m.inputs, specificationSha256: sha256(markdown) } }));
        await project.inputsGit.commitAll(`Spécification rédigée (tentative ${attempt})`);
        project.journal({ kind: "specDrafted", attempt });
        rmSync(project.rejectedSpecificationPath, { force: true });
        return { ok: true, specification: markdown };
      }
      feedback = issues.join("\n");
      previous = markdown;
      const lintRepair = rank === 0 && lintRepairs < MAX_LINT_REPAIRS;
      project.journal({ kind: lintRepair ? "specLintRepaired" : "specRejected", attempt, issues });
      if (!best || rank > best.rank || (rank === best.rank && issues.length <= best.issues.length)) best = { markdown, issues, rank };
      if (lintRepair) lintRepairs++;
      else substantive++;
    }
    const kept = best !== undefined;
    if (best && best !== baselineBest) this.keepDraft(best);
    return { ok: false, issues: best?.issues ?? [], kept };
  }

  private keepDraft(draft: { markdown: string; issues: string[]; rank: number }): void {
    const { project } = this.deps;
    mkdirSync(dirname(project.rejectedSpecificationPath), { recursive: true });
    writeFileSync(project.rejectedSpecificationPath, draft.markdown.endsWith("\n") ? draft.markdown : `${draft.markdown}\n`);
    project.journal({ kind: "specDraftKept", path: project.rejectedSpecificationPath, issues: draft.issues, rank: draft.rank });
  }

  /** Recalcul indépendant de chaque exemple par un autre rôle (et un autre modèle). */
  private async oracleIssues(markdown: string): Promise<string[]> {
    const oracle = await this.deps.llm.chatJson("testCaseOracle", [
      { role: "system", content: "Tu recalcules, à partir des seules règles de la spécification, le résultat de chaque exemple du tableau de cas de test, sans te fier à la colonne de résultat. Réponds en JSON : {\"examples\": [{\"id\": \"…\", \"expectedInSpec\": \"…\", \"recomputed\": \"…\", \"matches\": true|false}]}" },
      { role: "user", content: markdown },
    ], oracleSchema);
    return oracle.examples
      .filter((e) => !e.matches)
      .map((e) => `[exemple ${e.id}] la spécification indique « ${e.expectedInSpec} » mais le recalcul donne « ${e.recomputed} ».`);
  }

  /** Carte d'identité du jeu pour la porte 1, générée depuis la spécification et relue par le Gardien. */
  async kidCard(): Promise<KidCard> {
    const spec = readFileSync(this.deps.project.specificationPath, "utf8");
    const card = await this.deps.llm.chatJson("kidSummary", [
      { role: "system", content: "Résume cette spécification pour un enfant de 10 ans, sans aucun mot technique, en phrases très courtes. Chaque information doit venir de la spécification, rien d'inventé. Donne 2 ou 3 exemples sous forme de question (« Si je fais…, qu'est-ce qui se passe ? ») et de réponse tirées des cas de test. Réponds en JSON : {\"title\", \"goal\", \"howToPlay\": [], \"win\", \"lose\", \"levels\": [], \"examples\": [{\"question\", \"answer\"}]}" },
      { role: "user", content: spec },
    ], kidCardSchema);
    const verdict = await this.deps.guardian.check(JSON.stringify(card), "factoryOutput");
    if (verdict.decision !== "accept") throw new Error("La carte d'identité n'a pas passé le Gardien.");
    writeFileSync(this.cardPath, `${JSON.stringify(card, null, 2)}\n`);
    return card;
  }

  /** Meilleure version refusée gardée par `draft`, avec ses remarques (pour un adulte). */
  rejectedDraft(): { markdown: string; issues: string[]; rank?: number } | undefined {
    const path = this.deps.project.rejectedSpecificationPath;
    if (!existsSync(path)) return undefined;
    const kept = this.deps.project.readJournal().filter((e) => e.kind === "specDraftKept").at(-1);
    const issues = Array.isArray(kept?.issues) ? (kept.issues as unknown[]).map(String) : [];
    const rank = typeof kept?.rank === "number" ? kept.rank : undefined;
    return { markdown: readFileSync(path, "utf8"), issues, ...(rank === undefined ? {} : { rank }) };
  }

  readCard(): KidCard | undefined {
    return existsSync(this.cardPath) ? (JSON.parse(readFileSync(this.cardPath, "utf8")) as KidCard) : undefined;
  }

  /** Refus à la porte : les cases liées au motif repassent à « proposée ». */
  reopenSlotsFor(reasonId: string): void {
    const reason = SPEC_REJECTION_REASONS[reasonId];
    if (!reason) return;
    const sheet = this.files.readSheet(SPEC_SLOTS);
    for (const slot of reason.slots) {
      const s = sheet.slots[slot];
      if (s && s.status === "confirmed") s.status = "proposed";
    }
    this.files.writeSheet(sheet);
  }
}
