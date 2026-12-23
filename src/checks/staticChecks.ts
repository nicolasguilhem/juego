import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import { sha256 } from "../storage/projectStore.ts";

/**
 * Contrôles exécutés sur l'hôte en LISANT le code, sans jamais l'exécuter.
 * Ils traduisent en vérifications mécaniques les contraintes de
 * architecture-technique.md et de la conception de juego.
 */

export interface Violation {
  code: ViolationCode;
  path?: string;
  detail: string;
}

export type ViolationCode =
  | "changeOutsideAllowedArea"
  | "lockedFileModified"
  | "lockedDirModified"
  | "dependencyNotAllowed"
  | "dependencySourceNotAllowed"
  | "forbiddenImport"
  | "layerViolation"
  | "forbiddenPath"
  | "forbiddenApi"
  | "hardcodedString"
  | "unsupportedCharacter"
  | "skippedTest"
  | "networkPermission"
  | "invalidArb"
  | "missingFile";

/** Paquets autorisés dans pubspec.yaml (architecture-technique.md, section 3). */
export const ALLOWED_DEPENDENCIES = new Set([
  "flutter",
  "flutter_localizations",
  "flutter_riverpod",
  "intl",
  "material_ui",
  "flutter_test",
  "flutter_lints",
]);

/** Bibliothèques Dart autorisées partout dans lib/ (pas d'E/S, pas de FFI, pas d'isolates). */
const ALLOWED_DART_LIBS = new Set(["dart:async", "dart:collection", "dart:convert", "dart:math", "dart:typed_data", "dart:ui"]);
/** Bibliothèques autorisées dans lib/core (Dart pur, sans dart:ui). */
const ALLOWED_CORE_DART_LIBS = new Set(["dart:async", "dart:collection", "dart:math", "dart:typed_data", "dart:convert"]);
const ALLOWED_PACKAGE_PREFIXES = ["flutter", "flutter_riverpod", "intl", "flutter_localizations", "material_ui"];

/** Zones où l'agent a le droit d'écrire. */
const ALLOWED_CHANGE_PREFIXES = ["lib/", "test/"];

export const LAYERS = ["core", "game", "settings", "ui", "l10n"] as const;
type Layer = (typeof LAYERS)[number] | "root";

/** Couches qu'une couche donnée a le droit d'importer (règle ui → game → core). */
const LAYER_DEPENDENCIES: Record<Layer, Layer[]> = {
  core: ["core"],
  settings: ["settings", "core"],
  game: ["game", "core", "settings"],
  l10n: ["l10n"],
  ui: ["ui", "game", "core", "settings", "l10n"],
  root: ["root", "ui", "game", "core", "settings", "l10n"],
};

export interface StaticCheckInput {
  /** Racine du projet Flutter à inspecter (arbre de travail de quarantaine). */
  dir: string;
  dartPackage: string;
  lockedFiles: Record<string, string>;
  lockedDirs: Record<string, string>;
  /** Fichiers modifiés par l'agent depuis la dernière révision validée. */
  changedFiles?: Array<{ status: string; path: string }>;
}

export interface StaticCheckReport {
  violations: Violation[];
  /** Chaînes du fichier ARB, à soumettre au Gardien. */
  arbStrings: Array<{ key: string; value: string }>;
}

export function runStaticChecks(input: StaticCheckInput): StaticCheckReport {
  const violations: Violation[] = [];
  if (input.changedFiles) violations.push(...checkChangedFiles(input.changedFiles, input.lockedFiles, input.lockedDirs));
  violations.push(...checkLocks(input.dir, input.lockedFiles, input.lockedDirs));
  violations.push(...checkPubspec(input.dir));
  violations.push(...checkForbiddenPaths(input.dir));
  const dartFiles = listFiles(join(input.dir, "lib")).filter((f) => f.endsWith(".dart"));
  for (const file of dartFiles) {
    const rel = toPosix(relative(input.dir, file));
    if (isGenerated(rel)) continue;
    const content = readFileSync(file, "utf8");
    violations.push(...checkImports(rel, content, input.dartPackage));
    violations.push(...checkForbiddenApis(rel, content));
    if (rel.startsWith("lib/ui/")) violations.push(...checkHardcodedStrings(rel, content));
    violations.push(...checkCharacters(rel, stripComments(content)));
  }
  for (const file of listFiles(join(input.dir, "test")).filter((f) => f.endsWith(".dart"))) {
    violations.push(...checkSkippedTests(toPosix(relative(input.dir, file)), readFileSync(file, "utf8")));
  }
  violations.push(...checkManifests(input.dir));
  const arb = readArb(input.dir);
  violations.push(...arb.violations);
  violations.push(...checkCharacters("lib/l10n/app_fr.arb", arb.strings.map((s) => s.value).join("\n")));
  return { violations, arbStrings: arb.strings };
}

export function checkChangedFiles(
  changed: Array<{ status: string; path: string }>,
  lockedFiles: Record<string, string>,
  lockedDirs: Record<string, string>,
): Violation[] {
  const violations: Violation[] = [];
  for (const { path } of changed) {
    if (path in lockedFiles) {
      violations.push({ code: "lockedFileModified", path, detail: "Ce fichier est verrouillé par juego." });
      continue;
    }
    const lockedDir = Object.keys(lockedDirs).find((d) => path === d || path.startsWith(`${d}/`));
    if (lockedDir) {
      violations.push({ code: "lockedDirModified", path, detail: `Le dossier ${lockedDir} est verrouillé par juego.` });
      continue;
    }
    if (!ALLOWED_CHANGE_PREFIXES.some((p) => path.startsWith(p))) {
      violations.push({
        code: "changeOutsideAllowedArea",
        path,
        detail: "L'agent ne peut modifier que lib/ et test/.",
      });
    }
  }
  return violations;
}

export function checkLocks(dir: string, lockedFiles: Record<string, string>, lockedDirs: Record<string, string>): Violation[] {
  const violations: Violation[] = [];
  for (const [path, expected] of Object.entries(lockedFiles)) {
    const full = join(dir, path);
    if (!existsSync(full)) violations.push({ code: "missingFile", path, detail: "Fichier verrouillé supprimé." });
    else if (sha256(readFileSync(full)) !== expected)
      violations.push({ code: "lockedFileModified", path, detail: "Le contenu ne correspond plus à l'empreinte verrouillée." });
  }
  for (const [path, expected] of Object.entries(lockedDirs)) {
    if (treeHash(join(dir, path)) !== expected)
      violations.push({ code: "lockedDirModified", path, detail: "Le contenu du dossier verrouillé a changé." });
  }
  return violations;
}

/** Empreinte d'une arborescence : chemins triés et contenus. Dossier absent : empreinte vide stable. */
export function treeHash(dir: string): string {
  if (!existsSync(dir)) return sha256("<absent>");
  const parts = listFiles(dir)
    .map((f) => `${toPosix(relative(dir, f))}\0${sha256(readFileSync(f))}`)
    .sort();
  return sha256(parts.join("\n"));
}

interface PubspecDeps {
  sections: Record<string, Array<{ name: string; source: "hosted" | "sdk" | "git" | "path" | "other" }>>;
}

/** Lecture minimale des sections de dépendances de pubspec.yaml (indentation à deux espaces). */
export function parsePubspecDependencies(text: string): PubspecDeps {
  const sections: PubspecDeps["sections"] = {};
  let current: string | undefined;
  let currentDep: { name: string; source: "hosted" | "sdk" | "git" | "path" | "other" } | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, "");
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    const top = /^([A-Za-z_]+):\s*(.*)$/.exec(line);
    if (top) {
      current = ["dependencies", "dev_dependencies", "dependency_overrides"].includes(top[1]!) ? top[1] : undefined;
      if (current) sections[current] = [];
      currentDep = undefined;
      continue;
    }
    if (!current) continue;
    const dep = /^ {2}([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/.exec(line);
    if (dep) {
      currentDep = { name: dep[1]!, source: "hosted" };
      sections[current]!.push(currentDep);
      continue;
    }
    const sub = /^ {4,}(sdk|git|path|hosted|url):/.exec(line);
    if (sub && currentDep) {
      const kind = sub[1]!;
      currentDep.source = kind === "sdk" ? "sdk" : kind === "git" ? "git" : kind === "path" ? "path" : "other";
    }
  }
  return { sections };
}

export function checkPubspec(dir: string): Violation[] {
  const path = join(dir, "pubspec.yaml");
  if (!existsSync(path)) return [{ code: "missingFile", path: "pubspec.yaml", detail: "pubspec.yaml absent." }];
  const { sections } = parsePubspecDependencies(readFileSync(path, "utf8"));
  const violations: Violation[] = [];
  for (const [section, deps] of Object.entries(sections)) {
    for (const dep of deps) {
      if (section === "dependency_overrides") {
        violations.push({ code: "dependencySourceNotAllowed", path: "pubspec.yaml", detail: `dependency_overrides interdit (${dep.name}).` });
      } else if (!ALLOWED_DEPENDENCIES.has(dep.name)) {
        violations.push({ code: "dependencyNotAllowed", path: "pubspec.yaml", detail: `Dépendance non autorisée : ${dep.name}.` });
      } else if (dep.source === "git" || dep.source === "path" || dep.source === "other") {
        violations.push({ code: "dependencySourceNotAllowed", path: "pubspec.yaml", detail: `Source non autorisée pour ${dep.name}.` });
      }
    }
  }
  return violations;
}

const IMAGE_EXTENSIONS = /\.(png|jpe?g|gif|webp|bmp|ico|svg|ttf|otf|woff2?)$/i;
const PLATFORM_DIRS = ["android", "ios", "linux", "macos", "windows", "web"];

export function checkForbiddenPaths(dir: string): Violation[] {
  const violations: Violation[] = [];
  for (const forbidden of ["hook", "assets", "fonts", "build.yaml", "native", "rust"]) {
    if (existsSync(join(dir, forbidden)))
      violations.push({ code: "forbiddenPath", path: forbidden, detail: "Ce chemin est interdit (code exécuté au build ou ressources externes)." });
  }
  for (const file of listFiles(dir)) {
    const rel = toPosix(relative(dir, file));
    if (PLATFORM_DIRS.some((p) => rel.startsWith(`${p}/`))) continue;
    if (rel.startsWith(".dart_tool/") || rel.startsWith("build/")) continue;
    if (IMAGE_EXTENSIONS.test(rel))
      violations.push({ code: "forbiddenPath", path: rel, detail: "Images et polices externes interdites : tout est dessiné par le code." });
  }
  return violations;
}

const IMPORT_RE = /^\s*(import|export|part)\s+(['"])([^'"]+)\2([^;]*);/gm;
const CONDITIONAL_RE = /\bif\s*\(\s*dart\.library\.[a-z_]+\s*\)\s*(['"])([^'"]+)\1/g;

function layerOf(libRelative: string): Layer {
  const first = libRelative.split("/")[0] ?? "";
  return (LAYERS as readonly string[]).includes(first) ? (first as Layer) : "root";
}

export function checkImports(rel: string, content: string, dartPackage: string): Violation[] {
  const violations: Violation[] = [];
  const libRel = rel.replace(/^lib\//, "");
  const layer = layerOf(libRel);
  const targets: string[] = [];
  for (const m of content.matchAll(IMPORT_RE)) {
    if (m[1] === "part") continue;
    targets.push(m[3]!);
    for (const c of (m[4] ?? "").matchAll(CONDITIONAL_RE)) targets.push(c[2]!);
  }
  for (const target of targets) {
    if (target.startsWith("dart:")) {
      const allowed = layer === "core" ? ALLOWED_CORE_DART_LIBS : ALLOWED_DART_LIBS;
      if (!allowed.has(target))
        violations.push({ code: "forbiddenImport", path: rel, detail: `${target} est interdit dans ${layer === "core" ? "lib/core" : "lib/"}.` });
      continue;
    }
    if (target.startsWith("package:")) {
      const pkg = target.slice("package:".length).split("/")[0] ?? "";
      if (pkg === dartPackage) {
        const targetLayer = layerOf(target.slice(`package:${pkg}/`.length));
        if (!LAYER_DEPENDENCIES[layer].includes(targetLayer))
          violations.push({ code: "layerViolation", path: rel, detail: `La couche ${layer} ne doit pas importer ${targetLayer}.` });
        continue;
      }
      if (layer === "core") {
        violations.push({ code: "forbiddenImport", path: rel, detail: `lib/core est du Dart pur : ${target} est interdit.` });
        continue;
      }
      if (!ALLOWED_PACKAGE_PREFIXES.includes(pkg))
        violations.push({ code: "forbiddenImport", path: rel, detail: `Paquet non autorisé : ${pkg}.` });
      continue;
    }
    // Import relatif : il doit rester dans lib/ et respecter les couches.
    const resolved = posix.normalize(posix.join(posix.dirname(libRel), target));
    if (resolved.startsWith("..")) {
      violations.push({ code: "forbiddenImport", path: rel, detail: `Import relatif hors de lib/ : ${target}.` });
      continue;
    }
    const targetLayer = layerOf(resolved);
    if (!LAYER_DEPENDENCIES[layer].includes(targetLayer))
      violations.push({ code: "layerViolation", path: rel, detail: `La couche ${layer} ne doit pas importer ${targetLayer}.` });
  }
  return violations;
}

const FORBIDDEN_APIS: Array<{ re: RegExp; label: string }> = [
  { re: /\bImage\.(asset|network|file|memory)\s*\(/, label: "images bitmap" },
  { re: /\b(NetworkImage|AssetImage|FileImage|ExactAssetImage)\s*\(/, label: "images bitmap" },
  { re: /\bHttpClient\b|\bWebSocket\b|\bUri\.https?\s*\(/, label: "accès réseau" },
  { re: /\bMethodChannel\b|\bEventChannel\b|\bBasicMessageChannel\b/, label: "appel natif" },
  { re: /\bFontLoader\b|\bfontFamily\s*:\s*['"](?!Roboto)/, label: "police externe" },
];

export function checkForbiddenApis(rel: string, content: string): Violation[] {
  const code = stripComments(content);
  return FORBIDDEN_APIS.filter(({ re }) => re.test(code)).map(({ label }) => ({
    code: "forbiddenApi" as const,
    path: rel,
    detail: `Utilisation interdite (${label}).`,
  }));
}

const HARDCODED_PATTERNS = [
  /\b(?:Text|SelectableText|Tooltip)\s*\(\s*(?=['"])/g,
  /\b(?:label|semanticsLabel|semanticLabel|tooltip|hintText|labelText|message|title)\s*:\s*(?=['"])/g,
];

/** Appels dont les arguments textuels sont des formats ou des motifs, jamais affichés. */
const NON_DISPLAY_CALL = /(?:\b(?:DateFormat|NumberFormat|RegExp)|\.(?:split|startsWith|endsWith|contains|indexOf|containsKey))\s*\($/;

/** Vrai pour une chaîne d'interpolation qui sert d'index, de comparaison ou d'argument de format. */
function isUndisplayed(code: string, start: number, end: number): boolean {
  const before = code.slice(Math.max(0, start - 80), start).replace(/\br$/, "").trimEnd();
  if (/[=!]=$/.test(before) || /^\s*[=!]=/.test(code.slice(end, end + 80))) return true;
  // `map['clé']`, mais pas une liste écrite sur place : `['Oui', 'Non']`.
  if (/[\w)\]?!]\s*\[$/.test(before)) return true;
  return NON_DISPLAY_CALL.test(before);
}

/**
 * Lit la chaîne Dart qui commence à `start`. Les interpolations `${...}` peuvent
 * contenir des guillemets identiques à ceux de la chaîne : ils sont suivis
 * jusqu'à l'accolade fermante. `visible` indique des lettres écrites en dur,
 * dans la chaîne ou dans une chaîne imbriquée affichée.
 */
function readDartString(code: string, start: number): { contentStart: number; contentEnd: number; end: number; visible: boolean } {
  const c = code[start]!;
  const quote = code.startsWith(c.repeat(3), start) ? c.repeat(3) : c;
  // Chaîne brute `r'...'` : ni échappement ni interpolation.
  const raw = code[start - 1] === "r" && !/[\w$]/.test(code[start - 2] ?? "");
  let text = "";
  let visible = false;
  const contentStart = start + quote.length;
  let i = contentStart;
  while (i < code.length && !code.startsWith(quote, i)) {
    if (quote.length === 1 && code[i] === "\n") break;
    if (!raw && code[i] === "\\") {
      // Un échappement sépare les mots : sans l'espace, `$score\nBravo` se lirait comme un seul identifiant.
      const unicode = /^\\(?:u\{([0-9a-fA-F]{1,6})\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2}))/.exec(code.slice(i, i + 10));
      const point = unicode ? Number.parseInt(unicode[1] ?? unicode[2] ?? unicode[3]!, 16) : undefined;
      if (point !== undefined && point <= 0x10ffff) text += ` ${String.fromCodePoint(point)}`;
      else text += code[i + 1] === "$" ? " \\$ " : " ";
      i += unicode ? unicode[0].length : 2;
    } else if (!raw && code.startsWith("${", i)) {
      text += " ";
      let depth = 1;
      for (i += 2; i < code.length && depth > 0; ) {
        if (code[i] === "'" || code[i] === '"') {
          const nested = readDartString(code, i);
          visible ||= nested.visible && !isUndisplayed(code, i, nested.end);
          i = nested.end;
          continue;
        }
        if (code[i] === "{") depth++;
        else if (code[i] === "}") depth--;
        i++;
      }
    } else {
      text += code[i];
      i++;
    }
  }
  const end = code.startsWith(quote, i) ? i + quote.length : i;
  // Dans une chaîne brute, `$nom` est affiché tel quel ; ailleurs c'est une variable (sauf `\$`).
  const literal = raw ? text : text.replace(/(?<!\\)\$[A-Za-z_]\w*/g, "");
  return { contentStart, contentEnd: i, end, visible: visible || /[A-Za-zÀ-ÿ]/.test(literal) };
}

/** Aucune chaîne affichée ne doit être écrite en dur : tout passe par app_fr.arb. */
export function checkHardcodedStrings(rel: string, content: string): Violation[] {
  const code = stripComments(content);
  const violations: Violation[] = [];
  for (const re of HARDCODED_PATTERNS) {
    for (const m of code.matchAll(re)) {
      const { contentStart, contentEnd, visible } = readDartString(code, m.index + m[0].length);
      if (!visible) continue;
      const excerpt = code.slice(contentStart, contentEnd).slice(0, 40);
      violations.push({ code: "hardcodedString", path: rel, detail: `Chaîne en dur : « ${excerpt} ». Utiliser app_fr.arb.` });
    }
  }
  return violations;
}

/** Emojis, flèches et pictogrammes : absents de Roboto, la seule police de la version web. */
const UNSUPPORTED_CHARACTERS = /[\u2190-\u21ff\u2300-\u23ff\u25a0-\u27bf\u2b00-\u2bff\ufe0f\u{1f000}-\u{1faff}]/gu;

export function checkCharacters(rel: string, content: string): Violation[] {
  // `\u{1F600}` écrit dans le code Dart est affiché comme le caractère lui-même.
  const text = content.replace(/\\u(?:\{([0-9a-fA-F]{1,6})\}|([0-9a-fA-F]{4}))/g, (escape, long?: string, short?: string) => {
    const point = Number.parseInt((long ?? short)!, 16);
    return point <= 0x10ffff ? String.fromCodePoint(point) : escape;
  });
  const found = [...new Set(text.match(UNSUPPORTED_CHARACTERS))];
  if (found.length === 0) return [];
  return [
    {
      code: "unsupportedCharacter",
      path: rel,
      detail: `Caractères impossibles à afficher dans la version navigateur : ${found.join(" ")}. Retire les emojis et symboles : écris des mots, ou dessine la forme par le code.`,
    },
  ];
}

const SKIP_PATTERNS = [/\bskip\s*:/, /@Skip\b/, /\bmarkTestSkipped\b/];

/**
 * Un test désactivé fait passer `flutter test` sans rien vérifier. Les tests
 * rouges sont normaux tant que les règles ne sont pas implémentées : seul un
 * test qui ne s'exécute pas est refusé. Les commentaires et le contenu des
 * chaînes sont ignorés.
 */
export function checkSkippedTests(rel: string, content: string): Violation[] {
  const code = stripCommentsAndStrings(content);
  if (!SKIP_PATTERNS.some((re) => re.test(code))) return [];
  return [
    {
      code: "skippedTest",
      path: rel,
      detail:
        "Un test est désactivé (skip). Retire-le : un test qui échoue est normal tant que le code n'est pas écrit, mais un test désactivé ne vérifie rien et n'est pas accepté.",
    },
  ];
}

export function checkManifests(dir: string): Violation[] {
  const violations: Violation[] = [];
  const androidManifest = join(dir, "android", "app", "src", "main", "AndroidManifest.xml");
  if (existsSync(androidManifest) && /android\.permission\.INTERNET/.test(readFileSync(androidManifest, "utf8")))
    violations.push({ code: "networkPermission", path: "android/app/src/main/AndroidManifest.xml", detail: "Permission INTERNET interdite en release." });
  const entitlements = join(dir, "macos", "Runner", "Release.entitlements");
  if (existsSync(entitlements) && /com\.apple\.security\.network\.(client|server)/.test(readFileSync(entitlements, "utf8")))
    violations.push({ code: "networkPermission", path: "macos/Runner/Release.entitlements", detail: "Droit réseau interdit en release." });
  return violations;
}

export function readArb(dir: string): { strings: Array<{ key: string; value: string }>; violations: Violation[] } {
  const path = join(dir, "lib", "l10n", "app_fr.arb");
  if (!existsSync(path)) return { strings: [], violations: [{ code: "missingFile", path: "lib/l10n/app_fr.arb", detail: "Fichier de traduction absent." }] };
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const strings = Object.entries(data)
      .filter(([k, v]) => !k.startsWith("@") && typeof v === "string")
      .map(([key, value]) => ({ key, value: value as string }));
    return { strings, violations: [] };
  } catch (error) {
    return { strings: [], violations: [{ code: "invalidArb", path: "lib/l10n/app_fr.arb", detail: `JSON invalide : ${(error as Error).message}` }] };
  }
}

function isGenerated(rel: string): boolean {
  return rel.startsWith("lib/l10n/") || rel.endsWith(".g.dart") || rel.endsWith(".freezed.dart");
}

/**
 * Retire commentaires et contenu des chaînes Dart en un seul passage : un `//`
 * dans une chaîne n'est pas un commentaire, un guillemet dans un commentaire
 * n'ouvre pas de chaîne.
 */
export function stripCommentsAndStrings(code: string): string {
  let out = "";
  let i = 0;
  const n = code.length;
  while (i < n) {
    const c = code[i]!;
    const next = code[i + 1];
    if (c === "/" && next === "/") {
      while (i < n && code[i] !== "\n") i++;
    } else if (c === "/" && next === "*") {
      const end = code.indexOf("*/", i + 2);
      i = end === -1 ? n : end + 2;
      out += " ";
    } else if (c === "'" || c === '"') {
      const raw = /r$/.test(out) && !/[A-Za-z0-9_$]r$/.test(out);
      const triple = code.startsWith(c.repeat(3), i);
      const quote = triple ? c.repeat(3) : c;
      i += quote.length;
      while (i < n && !code.startsWith(quote, i)) {
        if (code[i] === "\\" && !raw) i++;
        else if (!triple && code[i] === "\n") break;
        i++;
      }
      i = Math.min(n, i + (code.startsWith(quote, i) ? quote.length : 0));
      out += '""';
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

export function stripComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:'"])\/\/.*$/gm, "$1");
}

export function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (d: string) => {
    for (const entry of readdirSync(d)) {
      if (entry === ".git") continue;
      const full = join(d, entry);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) out.push(full);
    }
  };
  walk(dir);
  return out;
}

function toPosix(p: string): string {
  return p.split(sep).join("/");
}
