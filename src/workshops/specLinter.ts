import { OKABE_ITO } from "../template/designTokens.ts";

export interface SpecIssue {
  code: string;
  detail: string;
}

/** Sections exigées par la section 15 de l'architecture (titres de niveau 2, accents facultatifs). */
export const REQUIRED_SECTIONS: Array<{ code: string; pattern: RegExp; label: string }> = [
  { code: "rules", pattern: /^##\s+\d*\.?\s*R[eè]gles du jeu/im, label: "Règles du jeu" },
  { code: "modes", pattern: /^##\s+\d*\.?\s*Modes de jeu/im, label: "Modes de jeu" },
  { code: "domain", pattern: /^##\s+\d*\.?\s*Mod[eè]le de domaine/im, label: "Modèle de domaine" },
  { code: "stateMachine", pattern: /^##\s+\d*\.?\s*Machine [aà] [ée]tats/im, label: "Machine à états" },
  { code: "screens", pattern: /^##\s+\d*\.?\s*[EÉ]crans/im, label: "Écrans et fonctionnalités" },
  { code: "outOfScope", pattern: /^##\s+\d*\.?\s*Hors p[ée]rim[eè]tre/im, label: "Hors périmètre" },
  { code: "openDecisions", pattern: /^##\s+\d*\.?\s*D[ée]cisions ouvertes/im, label: "Décisions ouvertes" },
];

/** Termes interdits hors des sections « Hors périmètre » et « Décisions ouvertes ». */
const FORBIDDEN_TERMS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /\ben ligne\b|\binternet\b|\bserveur\b|\bclassement mondial\b/i, reason: "fonction en ligne (architecture, section 2)" },
  { pattern: /\bsprites?\b|\bimages? bitmap\b|\bphotos?\b/i, reason: "images bitmap (architecture, section 7)" },
  { pattern: /\bsons?\b|\bmusique\b|\bbruitages?\b/i, reason: "sons exclus de la v1" },
  { pattern: /\bindices?\b/i, reason: "indices exclus de la v1" },
  { pattern: /\bachats?\b|\bpublicit[ée]s?\b|\bcompte utilisateur\b/i, reason: "achats, publicité ou compte" },
  { pattern: /\btemps r[ée]el\b|\bphysique\b|\b3D\b/i, reason: "hors du périmètre technique (temps réel, physique, 3D)" },
];

function sections(markdown: string): Array<{ title: string; body: string }> {
  const parts = markdown.split(/^##\s+/m).slice(1);
  return parts.map((p) => {
    const newline = p.indexOf("\n");
    return { title: p.slice(0, newline < 0 ? undefined : newline).trim(), body: newline < 0 ? "" : p.slice(newline + 1) };
  });
}

/**
 * Contrôle mécanique de la spécification produite par le Rédacteur. Le
 * Contrôleur de conformité (LLM) complète ce contrôle, il ne le remplace pas.
 */
export function lintSpecification(markdown: string): SpecIssue[] {
  const issues: SpecIssue[] = [];
  for (const s of REQUIRED_SECTIONS) {
    if (!s.pattern.test(markdown)) issues.push({ code: `missingSection:${s.code}`, detail: `Section manquante : ${s.label}.` });
  }

  const all = sections(markdown);
  const open = all.find((s) => /^\d*\.?\s*D[ée]cisions ouvertes/i.test(s.title));
  if (open) {
    const remaining = open.body
      .split("\n")
      .filter((l) => /^\s*[-*]\s+/.test(l))
      .filter((l) => !/^\s*[-*]\s+(aucune|rien)/i.test(l));
    if (remaining.length > 0)
      issues.push({ code: "openDecisions", detail: `Il reste ${remaining.length} décision(s) ouverte(s) : chaque doute doit être tranché avec l'enfant.` });
  }

  const machine = all.find((s) => /^\d*\.?\s*Machine [aà] [ée]tats/i.test(s.title));
  if (machine) {
    if (!/\|\s*Depuis\s*\|/i.test(machine.body)) issues.push({ code: "transitionTable", detail: "Tableau de transitions (Depuis | Événement | Vers) absent." });
    if (!/\bquit\b/.test(machine.body)) issues.push({ code: "quitTransition", detail: "La transition « quit » (retour au menu) doit figurer dans la machine à états." });
  }

  if (!/cas de test/i.test(markdown) || !/\|[^\n]*\|[^\n]*\|/.test(markdown))
    issues.push({ code: "testCases", detail: "Tableau de cas de test calculés à la main absent." });

  if (!/\bFacile\b/.test(markdown) || !/\b(Normal|Moyen|Difficile)\b/.test(markdown))
    issues.push({ code: "difficulty", detail: "Au moins deux niveaux de difficulté (Facile et Normal ou Difficile) sont attendus." });

  const scanned = all
    .filter((s) => !/Hors p[ée]rim[eè]tre|D[ée]cisions ouvertes/i.test(s.title))
    .map((s) => s.body)
    .join("\n");
  for (const term of FORBIDDEN_TERMS) {
    const match = term.pattern.exec(scanned);
    if (match) issues.push({ code: "forbiddenTerm", detail: `« ${match[0]} » : ${term.reason}.` });
  }

  const allowedHex = new Set(OKABE_ITO.map((c) => c.hex.toUpperCase()));
  for (const hex of markdown.match(/#[0-9A-Fa-f]{6}\b/g) ?? []) {
    if (!allowedHex.has(hex.toUpperCase())) issues.push({ code: "colorOutsidePalette", detail: `Couleur ${hex} hors de la palette accessible Okabe-Ito.` });
  }
  return issues;
}
