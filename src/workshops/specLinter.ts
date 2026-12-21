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
  // « en ligne » seul est ambigu (« ligne d'arrivée », « en ligne droite ») : on ne retient que l'usage réseau.
  { pattern: /\ben ligne\b(?!\s+(?:droite|de|d['’]))|\binternet\b|\bserveur\b|\bclassement mondial\b/i, reason: "fonction en ligne (architecture, section 2)" },
  { pattern: /\bsprites?\b|\bimages? bitmap\b|\bphotos?\b/i, reason: "images bitmap (architecture, section 7)" },
  // « son » est aussi un possessif (« son tour ») : on ne retient que le nom (« le son », « des sons »).
  { pattern: /\b(?:le|les|un|des|du|au|aux|ce|ces)\s+sons?\b|\bsons\b|\bsonores?\b|\bmusique\b|\bbruitages?\b/i, reason: "sons exclus de la v1" },
  // « indice » désigne aussi la position dans un tableau (« indices 0 à 23 ») : on ne retient que l'aide au joueur.
  { pattern: /\b(?:les?|des|un|une|aux?|d['’])\s*indices?\b(?!\s+(?:de\s+(?:tableau|liste|position|case)|`?\d))|\bindices?\s+(?:pour|au|aux)\s+(?:le\s+|les\s+)?joueurs?\b/i, reason: "indices exclus de la v1" },
  { pattern: /\bachats?\b|\bpublicit[ée]s?\b|\bcompte utilisateur\b/i, reason: "achats, publicité ou compte" },
  { pattern: /\btemps r[ée]el\b|\bphysique\b|\b3D\b/i, reason: "hors du périmètre technique (temps réel, physique, 3D)" },
];

/** Une mention niée (« pas de sons », « rien en ligne », « sans indice ») décrit une exclusion, pas une fonction demandée. */
const NEGATION = /\b(?:pas|sans|aucune?|aucuns?|ni|rien|jamais|hors|exclus?e?s?|interdits?e?s?|non)\b/i;

/** Découpe le texte en phrases courtes (ligne, puis ponctuation) pour juger chaque mention dans son contexte. */
function sentences(text: string): string[] {
  return text
    .split("\n")
    .flatMap((line) => line.split(/(?<=[.!?;])\s+/))
    .map((s) => s.trim())
    .filter(Boolean);
}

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
  const scannedSentences = sentences(scanned);
  for (const term of FORBIDDEN_TERMS) {
    for (const sentence of scannedSentences) {
      const match = term.pattern.exec(sentence);
      if (!match || NEGATION.test(sentence)) continue;
      const excerpt = sentence.length > 140 ? `${sentence.slice(0, 140)}…` : sentence;
      issues.push({ code: "forbiddenTerm", detail: `« ${match[0]} » : ${term.reason}. Phrase concernée : « ${excerpt} »` });
      break;
    }
  }

  // La spécification est fonctionnelle : le code n'apparaît qu'à la fabrication (phase 5).
  if (/^\s*(```|~~~)/m.test(markdown))
    issues.push({ code: "codeInSpec", detail: "Bloc de code interdit : la spécification est purement fonctionnelle. Remplace-le par des phrases, des listes ou des tableaux en français." });
  const technicalPattern = new RegExp(
    [
      String.raw`\blib\/[\w/.-]+`,
      String.raw`\b[\w-]+\.dart\b`,
      String.raw`\b(?:sealed class|enum|extends|void|Notifier|Provider|Riverpod)\b\s*[\w(<{]`,
      String.raw`\bfinal\s+[A-Z]\w*(?:<[^>\n]*>)?\s+\w+\s*[=;]`,
      String.raw`\bconst\s+[A-Z]\w*\(`,
      String.raw`\b[wW]idgets?\b`,
      String.raw`\b[a-z]+[A-Z]\w*\([^)\n]*\)\s*(?:→|->|:|;)`,
      String.raw`\b[a-z]+[A-Z]\w*\b`,
    ].join("|"),
    "g",
  );
  const technicalMatches = [...new Set([...markdown.replace(/^\s*\|[-:| ]+\|\s*$/gm, "").matchAll(technicalPattern)].map((m) => m[0].trim()))];
  if (technicalMatches.length > 0)
    issues.push({ code: "technicalDetail", detail: `${technicalMatches.slice(0, 8).map((t) => `« ${t} »`).join(", ")} : détail(s) technique(s) (chemin, type, fonction, signature ou nom de code). La spécification décrit seulement les règles, les données et les écrans, sans nom de code ; remplace-les tous.` });

  const allowedHex = new Set(OKABE_ITO.map((c) => c.hex.toUpperCase()));
  for (const hex of markdown.match(/#[0-9A-Fa-f]{6}\b/g) ?? []) {
    if (!allowedHex.has(hex.toUpperCase())) issues.push({ code: "colorOutsidePalette", detail: `Couleur ${hex} hors de la palette accessible Okabe-Ito.` });
  }
  return issues;
}
