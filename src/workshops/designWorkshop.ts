import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Guardian } from "../guardrails/guardian.ts";
import type { LlmClient } from "../llm/client.ts";
import { type Project, sha256 } from "../storage/projectStore.ts";
import { type DesignTokens, OKABE_ITO, generateThemeDart, parseDesignTokens } from "../template/designTokens.ts";
import { DESIGN_FINISH_LABEL, type SlotDefinition, type TurnResult, WorkshopFiles, archiveInput, interviewTurn, sheetToText } from "./common.ts";

/**
 * Couleurs d'interface proposées à l'enfant : une sélection fermée, dont le
 * contraste est garanti dans les deux thèmes. L'enfant choisit, il ne saisit
 * jamais de code couleur.
 */
export const INTERFACE_COLORS = {
  ocean: { label: "Bleu océan", light: { primary: "#0B5CAD", onPrimary: "#FFFFFF" }, dark: { primary: "#8CC8FF", onPrimary: "#0A2540" } },
  forest: { label: "Vert forêt", light: { primary: "#1B6B3A", onPrimary: "#FFFFFF" }, dark: { primary: "#8FD9A8", onPrimary: "#0D2B18" } },
  magic: { label: "Violet magique", light: { primary: "#6B3FA0", onPrimary: "#FFFFFF" }, dark: { primary: "#CDB3F5", onPrimary: "#2A1145" } },
  coral: { label: "Rouge corail", light: { primary: "#B3261E", onPrimary: "#FFFFFF" }, dark: { primary: "#FFB4A9", onPrimary: "#410E0B" } },
  sun: { label: "Orange soleil", light: { primary: "#9A4A00", onPrimary: "#FFFFFF" }, dark: { primary: "#FFB870", onPrimary: "#3A1D00" } },
  lagoon: { label: "Turquoise lagon", light: { primary: "#006A70", onPrimary: "#FFFFFF" }, dark: { primary: "#7FD8DE", onPrimary: "#00363A" } },
} as const;
export type InterfaceColor = keyof typeof INTERFACE_COLORS;

/** Libellés français des choix fermés, par case de la fiche de style. */
export const CHOICE_LABELS: Record<string, Record<string, string>> = {
  color: Object.fromEntries(Object.entries(INTERFACE_COLORS).map(([id, c]) => [id, c.label])),
  buttons: { pill: "Très arrondis", rounded: "Arrondis", square: "Carrés" },
  animations: { calm: "Calmes", lively: "Joyeuses" },
};

const fold = (t: string) => t.trim().toLowerCase().normalize("NFD").replace(/\p{Diacritic}/gu, "");

/** Ramène un identifiant ou un libellé français à l'identifiant ; valeur inconnue inchangée. */
export function choiceId(slotId: string, value: string): string {
  const labels = CHOICE_LABELS[slotId];
  if (!labels) return value;
  const v = fold(value);
  for (const [id, label] of Object.entries(labels)) if (fold(id) === v || fold(label) === v) return id;
  return value;
}

/** Texte montré à l'enfant : le libellé français d'un choix fermé, sinon la valeur telle quelle. */
export function displayDesignValue(slotId: string, value: string): string {
  const id = choiceId(slotId, value);
  return CHOICE_LABELS[slotId]?.[id] ?? value;
}

export const MOODS = ["espace", "océan", "forêt", "robots", "bonbons", "château", "neutre"] as const;

export const DESIGN_SLOTS: SlotDefinition[] = [
  { id: "gameName", label: "Le nom du jeu", hint: "nom choisi par l'enfant (sans nom réel de personne ni marque)", required: true },
  { id: "mood", label: "L'ambiance", hint: `une ambiance parmi : ${MOODS.join(", ")}`, required: true },
  { id: "color", label: "La couleur principale", hint: `un identifiant parmi : ${Object.entries(INTERFACE_COLORS).map(([id, c]) => `${id} (${c.label})`).join(", ")}`, required: true },
  { id: "buttons", label: "La forme des boutons", hint: "pill (très arrondis), rounded (arrondis) ou square (carrés)", required: true },
  { id: "animations", label: "Les animations", hint: "calm (calmes) ou lively (joyeuses), toujours courtes", required: true },
  { id: "icon", label: "L'icône", hint: "une forme et une couleur de la palette de jeu (ex. étoile bleue)", required: true },
  { id: "mascot", label: "La mascotte", hint: "petit personnage dessiné avec des formes simples, ou « aucune »", required: false },
];

export function designInterviewPrompt(revisionReason?: string): string {
  return `Tu es le Designer de juego, une application qui aide un enfant de 10 à 12 ans à choisir le style de son jeu.
Remplis la fiche de style avec lui, une question à la fois, en proposant toujours des choix concrets dans quickReplies.
Les valeurs des cases color, buttons et animations DOIVENT être un des identifiants indiqués (ex. "ocean", "pill", "calm") ;
montre à l'enfant les libellés en français, jamais les identifiants. Si l'enfant dit « Vert forêt », la valeur de la case est "forest".
Les couleurs des pièces du jeu sont déjà fixées par une palette accessible (une forme par couleur) : explique-le simplement si besoin.
Pas d'images ni de personnages existants (marques, dessins animés) : tout est dessiné avec des formes.
Passe une case à "confirmed" seulement quand l'enfant a dit oui. Ne demande jamais d'information personnelle.
${revisionReason ? `\nL'enfant a refusé les maquettes précédentes. Motif : « ${revisionReason} ». Commence par ce point.` : ""}
Réponds en JSON : {"reply": "...", "quickReplies": ["..."], "slotUpdates": [{"slot": "...", "value": "...", "status": "proposed|confirmed"}], "ideaForLater": null}`;
}

const SURFACES = {
  light: { surface: "#FAFAF7", onSurface: "#1C1B1F" },
  dark: { surface: "#121417", onSurface: "#ECECEC" },
};

/** Calcule les jetons à partir des choix de l'enfant : aucun LLM, contraste vérifié. */
export function tokensFromChoices(choices: { mood: string; color: string; buttons: string; animations: string }): DesignTokens {
  const colorId = choiceId("color", choices.color);
  const color = INTERFACE_COLORS[(colorId in INTERFACE_COLORS ? colorId : "ocean") as InterfaceColor];
  const buttons = choiceId("buttons", choices.buttons);
  const buttonShape = ["pill", "rounded", "square"].includes(buttons) ? buttons : "rounded";
  return parseDesignTokens({
    schemaVersion: 1,
    mood: MOODS.includes(choices.mood as (typeof MOODS)[number]) ? choices.mood : "neutre",
    buttonShape,
    radius: buttonShape === "square" ? 4 : 16,
    spacing: 8,
    animationMs: choiceId("animations", choices.animations) === "lively" ? 280 : 180,
    light: { ...color.light, ...SURFACES.light },
    dark: { ...color.dark, ...SURFACES.dark },
  });
}

export const DESIGN_REJECTION_REASONS: Record<string, { label: string; slots: string[] }> = {
  colors: { label: "Les couleurs", slots: ["color", "mood"] },
  name: { label: "Le nom", slots: ["gameName"] },
  buttons: { label: "La forme des boutons", slots: ["buttons"] },
  board: { label: "Le plateau", slots: ["mood"] },
  icon: { label: "L'icône ou la mascotte", slots: ["icon", "mascot"] },
  other: { label: "Autre chose", slots: [] },
};

export interface DesignWorkshopDeps {
  project: Project;
  llm: LlmClient;
  guardian: Guardian;
}

export class DesignWorkshop {
  readonly files: WorkshopFiles;

  constructor(private readonly deps: DesignWorkshopDeps) {
    this.files = new WorkshopFiles(deps.project, "fiche-style");
  }

  get mockupPath(): string {
    return join(this.deps.project.inputsDir, "design", "maquettes", "maquettes.html");
  }

  message(kidText: string): Promise<TurnResult> {
    const state = this.deps.project.readMeta().state;
    return interviewTurn(
      {
        project: this.deps.project,
        llm: this.deps.llm,
        guardian: this.deps.guardian,
        files: this.files,
        slots: DESIGN_SLOTS,
        finishLabel: DESIGN_FINISH_LABEL,
        role: "designer",
        systemPrompt: designInterviewPrompt(state.revision ? state.lastReason : undefined),
        iteration: state.iteration,
      },
      kidText,
    );
  }

  /** Produit design-tokens.json (déterministe), design.md (LLM relu par le Gardien) et les maquettes. */
  async draft(): Promise<{ ok: true; tokens: DesignTokens } | { ok: false; issues: string[] }> {
    const { project, llm, guardian } = this.deps;
    const sheet = this.files.readSheet(DESIGN_SLOTS);
    const value = (id: string) => sheet.slots[id]?.value ?? "";
    let tokens: DesignTokens;
    try {
      tokens = tokensFromChoices({ mood: value("mood"), color: value("color"), buttons: value("buttons"), animations: value("animations") });
    } catch (error) {
      return { ok: false, issues: [(error as Error).message] };
    }
    const spec = existsSync(project.specificationPath) ? readFileSync(project.specificationPath, "utf8") : "";
    const notes = await llm.chatJson("designer", [
      { role: "system", content: "Rédige design.md en Markdown, en français : ambiance, identité (nom, icône, mascotte dessinée en formes), règles de mise en page du plateau propres à ce jeu, ton des textes. Ne redéfinis ni les couleurs ni les jetons (fournis par juego), n'ajoute ni image ni police externe. Réponds en JSON : {\"markdown\": \"...\"}" },
      { role: "user", content: `<fiche_de_style>\n${sheetToText(sheet, DESIGN_SLOTS)}\n</fiche_de_style>\n<jetons>\n${JSON.stringify(tokens)}\n</jetons>\n<specification>\n${spec}\n</specification>` },
    ], z.object({ markdown: z.string().min(50) }));
    const verdict = await guardian.check(notes.markdown, "factoryOutput");
    if (verdict.decision !== "accept") return { ok: false, issues: [`Gardien : ${verdict.category ?? verdict.decision}`] };

    archiveInput(project, project.designNotesPath, "design");
    mkdirSync(dirname(project.designTokensPath), { recursive: true });
    writeFileSync(project.designTokensPath, `${JSON.stringify(tokens, null, 2)}\n`);
    writeFileSync(project.designNotesPath, notes.markdown);
    mkdirSync(dirname(this.mockupPath), { recursive: true });
    writeFileSync(this.mockupPath, renderMockups({ tokens, gameName: value("gameName") || project.readMeta().name, icon: value("icon") }));
    await project.inputsGit.commitAll("Design et maquettes");
    project.journal({ kind: "designDrafted" });
    return { ok: true, tokens };
  }

  reopenSlotsFor(reasonId: string): void {
    const reason = DESIGN_REJECTION_REASONS[reasonId];
    if (!reason) return;
    const sheet = this.files.readSheet(DESIGN_SLOTS);
    for (const slot of reason.slots) {
      const s = sheet.slots[slot];
      if (s && s.status === "confirmed") s.status = "proposed";
    }
    this.files.writeSheet(sheet);
  }

  /** Itération d'amélioration visuelle : régénère le thème verrouillé du jeu et met son empreinte à jour. */
  async applyToSource(): Promise<void> {
    const { project } = this.deps;
    const tokens = parseDesignTokens(JSON.parse(readFileSync(project.designTokensPath, "utf8")));
    const themePath = join(project.sourceDir, "lib", "ui", "theme", "app_theme.dart");
    if (!existsSync(themePath)) return;
    const dart = generateThemeDart(tokens);
    writeFileSync(themePath, dart);
    project.updateMeta((m) => ({ ...m, lockedFiles: { ...m.lockedFiles, "lib/ui/theme/app_theme.dart": sha256(dart) } }));
    await project.sourceGit.commitAll("Thème régénéré depuis les nouveaux jetons de design");
  }
}

const SHAPES: Record<string, string> = {
  circle: '<circle cx="12" cy="12" r="9"/>',
  square: '<rect x="4" y="4" width="16" height="16" rx="2"/>',
  triangle: '<polygon points="12,3 21,20 3,20"/>',
  diamond: '<polygon points="12,2 22,12 12,22 2,12"/>',
  star: '<polygon points="12,2 14.9,8.6 22,9.3 16.6,14 18.2,21 12,17.3 5.8,21 7.4,14 2,9.3 9.1,8.6"/>',
  cross: '<path d="M8 3h8v5h5v8h-5v5H8v-5H3V8h5z"/>',
  hexagon: '<polygon points="12,2 21,7 21,17 12,22 3,17 3,7"/>',
  heart: '<path d="M12 21s-8-5.2-8-11a4.5 4.5 0 0 1 8-2.8A4.5 4.5 0 0 1 20 10c0 5.8-8 11-8 11z"/>',
};

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);
}

function peg(index: number, size = 36): string {
  const c = OKABE_ITO[index % OKABE_ITO.length]!;
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" role="img" aria-label="${c.label}, ${c.shapeLabel}"><g fill="${c.hex}" stroke="rgba(0,0,0,.35)" stroke-width="1">${SHAPES[c.shape]}</g></svg>`;
}

/**
 * Maquettes déterministes (menu, jeu, résultat) rendues depuis les jetons :
 * ce que l'enfant valide correspond aux couleurs, formes et boutons du jeu final.
 */
export function renderMockups(input: { tokens: DesignTokens; gameName: string; icon?: string }): string {
  const t = input.tokens;
  const radius = t.buttonShape === "pill" ? "999px" : `${t.radius}px`;
  const name = escapeHtml(input.gameName);
  const board = Array.from({ length: 4 }, (_, row) => `<div class="row">${[0, 1, 2, 3].map((i) => (row < 2 ? peg((i + row) % 4) : '<span class="slot"></span>')).join("")}</div>`).join("");
  const palette = [0, 1, 2, 3, 4, 5].map((i) => `<button class="peg" type="button">${peg(i, 32)}</button>`).join("");
  return `<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Maquettes — ${name}</title>
<style>
:root{--p:${t.light.primary};--op:${t.light.onPrimary};--s:${t.light.surface};--os:${t.light.onSurface};--r:${radius}}
:root[data-theme=dark]{--p:${t.dark.primary};--op:${t.dark.onPrimary};--s:${t.dark.surface};--os:${t.dark.onSurface}}
body{margin:0;font-family:system-ui,sans-serif;background:#d9dde3;color:#1c1b1f;padding:16px}
.bar{display:flex;gap:8px;align-items:center;margin-bottom:12px}.bar button{min-height:48px;padding:0 16px;border-radius:12px;border:2px solid #555;background:#fff;font:inherit}
.screens{display:flex;flex-wrap:wrap;gap:16px}
.phone{width:300px;min-height:560px;background:var(--s);color:var(--os);border-radius:28px;border:8px solid #222;padding:20px;display:flex;flex-direction:column;gap:14px;box-sizing:border-box}
h2{margin:0;font-size:1.4rem}.caption{font-size:.9rem;margin:4px 0 0;color:#333}
.btn{min-height:48px;border-radius:var(--r);border:none;background:var(--p);color:var(--op);font:600 1rem system-ui;padding:0 18px}
.btn.alt{background:transparent;color:var(--os);border:2px solid var(--os)}
.row{display:flex;gap:8px;justify-content:center}.slot{width:36px;height:36px;border-radius:50%;border:2px dashed currentColor;opacity:.35;box-sizing:border-box}
.palette{margin-top:auto;display:flex;flex-wrap:wrap;gap:6px;justify-content:center}.peg{min-width:48px;min-height:48px;border-radius:12px;border:2px solid transparent;background:transparent}
.big{font-size:3rem;text-align:center}
</style></head><body>
<div class="bar"><strong>Maquettes de ${name}</strong><button type="button" onclick="document.documentElement.dataset.theme=document.documentElement.dataset.theme==='dark'?'light':'dark'">Clair / sombre</button></div>
<div class="screens">
 <section><div class="phone" aria-label="Menu"><h2>${name}</h2><button class="btn" type="button">Jouer seul</button><button class="btn" type="button">Jouer à deux</button><button class="btn alt" type="button">Les règles</button><button class="btn alt" type="button">Réglages</button></div><p class="caption">Le menu</p></section>
 <section><div class="phone" aria-label="Écran de jeu"><h2>${name}</h2>${board}<div class="palette">${palette}</div><button class="btn" type="button">Valider</button></div><p class="caption">L'écran de jeu (le plateau dépend de ton jeu)</p></section>
 <section><div class="phone" aria-label="Résultat"><div class="big" aria-hidden="true">★</div><h2>Bravo, tu as gagné !</h2><button class="btn" type="button">Rejouer</button><button class="btn alt" type="button">Menu</button></div><p class="caption">Le résultat</p></section>
</div></body></html>
`;
}
