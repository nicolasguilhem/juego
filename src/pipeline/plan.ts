import type { Tier } from "../config.ts";

export interface StepCriteria {
  /** `flutter analyze` doit passer sans erreur ni avertissement. */
  analyze: boolean;
  /** « pass » : tous les tests verts ; « compile » : les tests compilent mais peuvent échouer. */
  tests: "pass" | "compile";
  /** Couverture minimale de lib/core (100 dès que le noyau est implémenté). */
  coreCoverage?: number;
  /** Au moins un fichier de test doit exister sous ce préfixe. */
  requireTestsUnder?: string;
}

export interface PlanStep {
  id: string;
  /** Titre technique (journal, vue adulte). */
  title: string;
  /** Libellé pour l'enfant. */
  kidLabel: string;
  tier: Tier;
  prompt: string;
  criteria: StepCriteria;
  /** Après validation, ces dossiers de tests sont verrouillés (empreintes). */
  lockTestsUnder?: string;
  /** Les tests verrouillés sous `lockTestsUnder` sont modifiables pendant cette étape, puis reverrouillés après relecture. */
  updatesLockedTests?: boolean;
  /** L'agent peut légitimement ne rien modifier ; les contrôles s'appliquent quand même à l'existant. */
  allowNoChange?: boolean;
  /** Les tests produits doivent être relus par le Contrôleur de conformité contre la spec. */
  reviewTestsAgainstSpec?: boolean;
  /** Une règle ambiguë relevée par la relecture est demandée à l'enfant (avant tout verrouillage). */
  askChild?: boolean;
}

const COMMON = `Lis d'abord ~/juego/entrants/architecture-technique.md, ~/juego/entrants/specification.md et, s'il existe, ~/juego/entrants/design.md.`;

/** Plan générique de architecture-technique.md (section 14), étapes 2 à 8 ; l'étape 1 est faite par le gabarit. */
export function initialPlan(): PlanStep[] {
  return [
    {
      id: "2a-tests-noyau",
      title: "Tests du noyau écrits avant l'implémentation",
      kidLabel: "J'apprends les règles de ton jeu et j'écris des exemples pour les vérifier",
      tier: "frontier",
      prompt: `${COMMON}
Étape 2a du plan. Écris dans test/core/ les tests du noyau (lib/core) à partir de TOUS les exemples calculés à la main de la spécification, des propriétés générales et de chaque cas d'erreur de validation.
Crée dans lib/core/ uniquement les déclarations nécessaires pour que les tests compilent (types, signatures) ; les corps des fonctions de règles lèvent UnimplementedError. N'implémente pas les règles.
Ne modifie pas les résultats attendus des exemples de la spécification.
Ces tests ÉCHOUENT forcément (UnimplementedError) : c'est attendu à cette étape, laisse-les rouges. N'utilise jamais skip, @Skip ni markTestSkipped : un test désactivé est refusé.`,
      criteria: { analyze: true, tests: "compile", requireTestsUnder: "test/core/" },
      lockTestsUnder: "test/core/",
      reviewTestsAgainstSpec: true,
      askChild: true,
    },
    {
      id: "2b-noyau",
      title: "Implémentation du noyau",
      kidLabel: "Je fabrique le cerveau du jeu",
      tier: "frontier",
      prompt: `${COMMON}
Étape 2b du plan. Implémente lib/core pour que tous les tests de test/core/ passent. Ces tests sont verrouillés : tu ne peux pas les modifier.
Respecte la section 5 de l'architecture (immuabilité, fonctions pures, aléatoire injecté, erreurs typées). Vise 100 % de couverture de lib/core ; ajoute des tests dans un NOUVEAU fichier de test/core/ si nécessaire.`,
      criteria: { analyze: true, tests: "pass", coreCoverage: 100 },
    },
    {
      id: "3-machine-a-etats",
      title: "Machine à états et contrôleur",
      kidLabel: "Je prépare l'enchaînement de la partie : début, tours, victoire",
      tier: "frontier",
      prompt: `${COMMON}
Étape 3 du plan. Implémente lib/game (état sealed, contrôleur Notifier Riverpod, providers injectables) selon la section 6 de l'architecture et la machine à états de la spécification.
Écris dans test/game/ un test pour chaque transition, les événements invalides dans chaque état et les cas limites. Tous les modes doivent être jouables par tests, sans interface.`,
      criteria: { analyze: true, tests: "pass", coreCoverage: 100 },
    },
    {
      id: "4-composants",
      title: "Composants d'interface",
      kidLabel: "Je dessine les pièces du jeu",
      tier: "standard",
      prompt: `${COMMON}
Étape 4 du plan. Crée les composants réutilisables de lib/ui/widgets/ décrits dans la spécification, dessinés par le code (aucune image), avec leurs libellés Semantics en français issus de lib/l10n/app_fr.arb.
Utilise uniquement le thème de lib/ui/theme/ (verrouillé, généré par juego). Écris les tests de widgets dans test/ui/.`,
      criteria: { analyze: true, tests: "pass", coreCoverage: 100 },
    },
    {
      id: "5-ecrans-jeu",
      title: "Écran de jeu, écran de résultat, mode le plus simple de bout en bout",
      kidLabel: "Je construis l'écran où tu vas jouer",
      tier: "frontier",
      prompt: `${COMMON}
Étape 5 du plan. Crée l'écran de jeu et l'écran de résultat, puis rends le mode le plus simple jouable de l'accueil à la fin. Mets à jour lib/ui/app.dart si nécessaire.
Toute chaîne affichée va dans lib/l10n/app_fr.arb. Écris les tests de parcours dans test/ui/.`,
      criteria: { analyze: true, tests: "pass", coreCoverage: 100 },
    },
    {
      id: "6-modes",
      title: "Modes supplémentaires et sécurité des informations cachées",
      kidLabel: "J'ajoute les autres façons de jouer",
      tier: "frontier",
      prompt: `${COMMON}
Étape 6 du plan. Ajoute les modes supplémentaires de la spécification (par exemple à plusieurs sur le même appareil), avec la sécurité de navigation des informations cachées (écrans remplacés et non empilés, écran de transition opaque) et le test qui vérifie que l'information cachée n'apparaît ni à l'écran ni dans l'arbre sémantique.`,
      criteria: { analyze: true, tests: "pass", coreCoverage: 100 },
    },
    {
      id: "7-menu-regles-reglages",
      title: "Menu, règles, réglages",
      kidLabel: "Je fabrique le menu et la page des règles",
      tier: "standard",
      prompt: `${COMMON}
Étape 7 du plan. Crée le menu principal, l'écran des règles (court, illustré par des formes dessinées, compréhensible à 7 ans) et l'écran de réglages avec les préréglages de difficulté de la spécification.`,
      criteria: { analyze: true, tests: "pass", coreCoverage: 100 },
    },
    {
      id: "8-finition",
      title: "Finition et audit d'accessibilité",
      kidLabel: "Je fais les finitions et je vérifie que tout le monde peut jouer",
      tier: "standard",
      prompt: `${COMMON}
Étape 8 du plan. Mise en page adaptative (< 600, 600-1024, > 1024 dp), thème sombre, réduction des animations (MediaQuery.disableAnimations), cibles tactiles de 48 dp, texte agrandi à 200 % sans troncature, libellés Semantics complets.
Ajoute les tests d'interface correspondants.`,
      criteria: { analyze: true, tests: "pass", coreCoverage: 100 },
    },
  ];
}

/** Plan d'une itération d'amélioration : nouveaux tests verrouillés, puis implémentation du delta. */
export function deltaPlan(changes: string[], iteration: number): PlanStep[] {
  const list = changes.map((c, i) => `${i + 1}. ${c}`).join("\n");
  // Seul un changement de règle réécrit la spécification : les anciens exemples peuvent alors être périmés.
  const rulesChanged = changes.some((c) => c.startsWith("[rule]"));
  return [
    {
      id: `delta${iteration}-tests`,
      title: "Tests des changements de règles",
      kidLabel: "J'écris des exemples pour tes nouvelles idées",
      tier: "frontier",
      prompt: `${COMMON}
Itération ${iteration}. La spécification a changé. Changements choisis par l'enfant :
${list}
${
        rulesChanged
          ? "Les tests de test/core/ sont déverrouillés pour cette étape. Mets à jour tous ceux que la nouvelle spécification contredit et ajoute les tests de ses nouveaux exemples. Ne supprime et n'affaiblis aucune vérification encore valable. Les tests qui attendent les nouvelles règles peuvent échouer tant qu'elles ne sont pas implémentées."
          : "Si des règles du noyau changent, ajoute dans un NOUVEAU fichier de test/core/ les tests correspondant aux nouveaux exemples de la spécification. Sinon, ne fais rien dans test/core/."
      }`,
      criteria: { analyze: true, tests: "compile" },
      lockTestsUnder: "test/core/",
      updatesLockedTests: rulesChanged,
      allowNoChange: true,
      reviewTestsAgainstSpec: true,
    },
    {
      id: `delta${iteration}-impl`,
      title: "Implémentation des changements",
      kidLabel: "J'ajoute tes améliorations",
      tier: "frontier",
      prompt: `${COMMON}
Itération ${iteration}. Implémente les changements suivants sans casser l'existant :
${list}
Tous les tests doivent passer, y compris ceux des itérations précédentes.`,
      criteria: { analyze: true, tests: "pass", coreCoverage: 100 },
    },
  ];
}

/** Réparation d'un jeu qui se construit pour l'ordinateur mais pas pour le navigateur. */
export function webFixStep(id: string, log: string): PlanStep {
  return {
    id,
    title: "Correction de la version navigateur",
    kidLabel: "Je répare ton jeu pour que tu puisses le tester",
    tier: "frontier",
    prompt: `${COMMON}
Le jeu passe les tests et se construit pour l'ordinateur, mais « flutter build web » échoue. Corrige le code de lib/ pour qu'il compile aussi pour le navigateur (dart2js : par exemple, aucun entier littéral au-delà de 2^53), sans changer les règles ni modifier les tests verrouillés.
Fin de la sortie de la construction web :
${log.slice(-3000)}`,
    criteria: { analyze: true, tests: "pass", coreCoverage: 100 },
  };
}

/** Consignes permanentes de l'agent (fichier AGENTS.md global dans la sandbox). */
export function buildAgentsMd(input: { gameName: string; dartPackage: string; lockedPaths: string[] }): string {
  const locked = input.lockedPaths.length > 0 ? input.lockedPaths.map((p) => `- ${p}`).join("\n") : "- (aucun pour l'instant)";
  return `# Consignes de juego

Tu es l'atelier de développement de juego, une application qui fabrique des jeux pour des enfants de 7 à 77 ans.
Le jeu s'appelle « ${input.gameName} » (paquet Dart \`${input.dartPackage}\`).

## Entrants (lecture seule)

- ~/juego/entrants/architecture-technique.md : architecture à suivre STRICTEMENT.
- ~/juego/entrants/specification.md : règles et fonctionnalités du jeu.
- ~/juego/entrants/design.md et design-tokens.json : identité visuelle, si présents.

## Règles absolues

1. Tu ne modifies QUE lib/ et test/. Jamais pubspec.yaml, analysis_options.yaml, l10n.yaml, ni les dossiers de plateforme.
2. Fichiers verrouillés, à ne jamais modifier ni supprimer :
${locked}
3. Aucune dépendance nouvelle. Aucun accès réseau. N'utilise jamais dart:io, dart:ffi, dart:isolate, ni d'image bitmap ou de police externe. Aucun emoji, flèche ni symbole (★ → ✓ ●…) dans les textes : ils ne s'afficheraient pas dans la version navigateur ; dessine les formes par le code.
4. Toute chaîne affichée ou libellé d'accessibilité va dans lib/l10n/app_fr.arb, en français simple et bienveillant.
5. Respecte les couches : ui → game → core ; lib/core est du Dart pur sans aucun import de package.
6. Avant de terminer : \`flutter pub get --offline\`, \`flutter analyze --no-pub\` puis \`flutter test --no-pub\`. \`flutter analyze\` doit être vert. \`flutter test\` doit l'être aussi, SAUF si l'énoncé de l'étape dit que des tests rouges sont attendus : alors laisse-les échouer et ne les désactive jamais (pas de skip). Si \`flutter pub get --offline\` échoue, ne tente pas de le réparer et n'utilise plus \`--no-pub\` : lance \`flutter analyze\` et \`flutter test\` normalement ; si les paquets restent introuvables, écris-le dans ton compte rendu au lieu de t'acharner (juego résout les paquets lui-même).
7. Tu n'as pas besoin de faire de commit : juego s'en charge.
8. Termine par un compte rendu de trois lignes maximum.

Juego vérifie lui-même tout ton travail dans un environnement séparé : un test modifié ou une règle contournée est toujours détecté et refusé.
`;
}
