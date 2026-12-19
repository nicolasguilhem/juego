import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { treeHash } from "../checks/staticChecks.ts";
import { type CommandRunner, runChecked } from "../process/runner.ts";
import { type Project, sha256 } from "../storage/projectStore.ts";
import { type DesignTokens, generateThemeDart, parseDesignTokens } from "./designTokens.ts";

export const TEMPLATE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "template", "flutter");

/** Fichiers du gabarit verrouillés après l'initialisation (relatifs à source/). */
export const LOCKED_TEMPLATE_FILES = [
  "pubspec.yaml",
  "analysis_options.yaml",
  "l10n.yaml",
  ".gitignore",
  "lib/main.dart",
  "lib/ui/theme/app_theme.dart",
  "test/architecture_test.dart",
];

/**
 * Étape 1 du plan, réalisée sans LLM : un projet Flutter limité à la
 * plateforme hôte, recouvert par le gabarit de l'usine, avec le thème généré
 * depuis les jetons de design validés. Les fichiers structurants et le
 * dossier de plateforme sont ensuite verrouillés par empreinte.
 */
export class ProjectInitializer {
  constructor(
    private readonly runner: CommandRunner,
    private readonly flutterCommand: string,
    private readonly templateDir = TEMPLATE_DIR,
  ) {}

  async initialize(project: Project): Promise<void> {
    const meta = project.readMeta();
    if (meta.completedSteps.includes("1-initialisation")) return;
    const dir = project.sourceDir;

    await runChecked(this.runner, this.flutterCommand, [
      "create",
      "--platforms",
      meta.hostPlatform,
      "--project-name",
      meta.dartPackage,
      "--org",
      "fr.usineajeux",
      "--no-pub",
      "--empty",
      dir,
    ]);
    rmSync(join(dir, "test", "widget_test.dart"), { force: true });

    this.copyTemplate(dir, { __PACKAGE__: meta.dartPackage, __NAME__: meta.name });
    const tokens = this.loadTokens(project);
    mkdirSync(join(dir, "lib", "ui", "theme"), { recursive: true });
    writeFileSync(join(dir, "lib", "ui", "theme", "app_theme.dart"), generateThemeDart(tokens));

    const lockedFiles: Record<string, string> = {};
    for (const file of LOCKED_TEMPLATE_FILES) lockedFiles[file] = sha256(readFileSync(join(dir, file)));
    const lockedDirs: Record<string, string> = { [meta.hostPlatform]: treeHash(join(dir, meta.hostPlatform)) };

    await project.sourceGit.commitAll("Étape 1 : initialisation par le gabarit de l'usine");
    await project.sourceGit.tag("etape-1-initialisation");
    project.updateMeta((m) => ({
      ...m,
      lockedFiles: { ...m.lockedFiles, ...lockedFiles },
      lockedDirs: { ...m.lockedDirs, ...lockedDirs },
      completedSteps: [...m.completedSteps, "1-initialisation"],
    }));
    project.journal({ kind: "initialized", platform: meta.hostPlatform, locked: Object.keys(lockedFiles) });
  }

  private loadTokens(project: Project): DesignTokens {
    const path = existsSync(project.designTokensPath)
      ? project.designTokensPath
      : join(this.templateDir, "design-tokens.default.json");
    return parseDesignTokens(JSON.parse(readFileSync(path, "utf8")));
  }

  private copyTemplate(target: string, replacements: Record<string, string>): void {
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) {
          walk(full);
          continue;
        }
        const rel = relative(this.templateDir, full).split(sep).join("/");
        if (rel === "design-tokens.default.json") continue;
        const destRel = rel === "gitignore" ? ".gitignore" : rel;
        let content = readFileSync(full, "utf8");
        for (const [key, value] of Object.entries(replacements)) {
          const safe = rel.endsWith(".arb") ? JSON.stringify(value).slice(1, -1) : value;
          content = content.split(key).join(safe);
        }
        const dest = join(target, destRel);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, content);
      }
    };
    walk(this.templateDir);
  }
}
