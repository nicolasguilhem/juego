/** Cibles d'emballage d'un jeu et manuel d'installation de chacune (gabarit, sans LLM). */

export const EXPORT_TARGETS = ["linux", "windows", "macos", "android"] as const;
export type ExportTarget = (typeof EXPORT_TARGETS)[number];

export const TARGET_LABELS: Record<ExportTarget, string> = { linux: "Linux", windows: "Windows", macos: "macOS", android: "Android" };

export function isExportTarget(value: unknown): value is ExportTarget {
  return (EXPORT_TARGETS as readonly unknown[]).includes(value);
}

export function archiveName(slug: string, iteration: number, target: ExportTarget): string {
  return `${slug}-v${iteration}-${target}.${target === "linux" ? "tar.gz" : "zip"}`;
}

export interface InstallGuide {
  title: string;
  steps: string[];
  notes: string[];
}

export function installGuide(target: ExportTarget, game: { name: string; slug: string; dartPackage: string }): InstallGuide {
  const title = `Installer « ${game.name} » sur ${TARGET_LABELS[target]}`;
  switch (target) {
    case "linux":
      return {
        title,
        steps: [
          "Copie l'archive (.tar.gz) sur l'ordinateur.",
          "Fais un clic droit sur l'archive, puis « Extraire ici ».",
          "Ouvre le dossier extrait, puis le dossier « jeu ».",
          `Double-clique sur le fichier « ${game.dartPackage} ». S'il ne s'ouvre pas : clic droit, Propriétés, « Autoriser l'exécution ».`,
        ],
        notes: [
          "Il faut un ordinateur Linux à processeur Intel ou AMD (64 bits).",
          "Si le jeu ne démarre pas, un adulte doit installer GTK 3 (paquet « libgtk-3-0 »).",
          "Garde tout le dossier « jeu » : le programme a besoin des fichiers qui l'entourent.",
        ],
      };
    case "windows":
      return {
        title,
        steps: [
          "Copie l'archive (.zip) sur l'ordinateur.",
          "Fais un clic droit sur l'archive, puis « Extraire tout ».",
          "Ouvre le dossier extrait, puis le dossier « jeu ».",
          `Double-clique sur « ${game.dartPackage}.exe ».`,
        ],
        notes: [
          "Windows peut afficher « Windows a protégé votre ordinateur » : un adulte clique sur « Informations complémentaires » puis « Exécuter quand même ».",
          "Si un fichier « VCRUNTIME140.dll » ou « MSVCP140.dll » manque, un adulte installe « Microsoft Visual C++ Redistributable » (site de Microsoft).",
          "Garde tout le dossier « jeu » : le programme a besoin des fichiers qui l'entourent.",
        ],
      };
    case "macos":
      return {
        title,
        steps: [
          "Copie l'archive (.zip) sur le Mac.",
          "Double-clique sur l'archive pour l'ouvrir.",
          "Ouvre le dossier « jeu » et glisse l'application dans « Applications ».",
          "La première fois : clic droit sur l'application, puis « Ouvrir ».",
        ],
        notes: [
          "L'application n'est pas signée : macOS peut la bloquer. Un adulte va alors dans Réglages Système, « Confidentialité et sécurité », puis « Ouvrir quand même ».",
        ],
      };
    case "android":
      return {
        title,
        steps: [
          "Copie l'archive (.zip) sur la tablette ou le téléphone.",
          "Ouvre l'archive avec l'application « Fichiers » et extrais-la.",
          `Touche le fichier « ${game.slug}.apk ».`,
          "Un adulte autorise l'installation d'applications de « sources inconnues » quand Android le demande, puis touche « Installer ».",
        ],
        notes: [
          "Ce jeu ne vient pas du Play Store : Play Protect peut demander une confirmation.",
          "Après l'installation, l'autorisation « sources inconnues » peut être retirée.",
          "Si une nouvelle version refuse de s'installer, désinstalle d'abord l'ancienne.",
        ],
      };
  }
}

export function guideText(guide: InstallGuide): string {
  return [guide.title, "", ...guide.steps.map((s, i) => `${i + 1}. ${s}`), "", "À savoir :", ...guide.notes.map((n) => `- ${n}`), ""].join("\n");
}
