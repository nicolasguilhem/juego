import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { makeTempDir } from "./helpers/tmp.ts";
import {
  checkChangedFiles, checkForbiddenApis, checkHardcodedStrings, checkImports, checkSkippedTests, parsePubspecDependencies, runStaticChecks, treeHash,
} from "../src/checks/staticChecks.ts";
import { sha256 } from "../src/storage/projectStore.ts";

function project(files: Record<string, string>): string {
  const dir = makeTempDir("checks-");
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

const PUBSPEC = `name: jeu
dependencies:
  flutter:
    sdk: flutter
  flutter_riverpod: ^3.0.0
dev_dependencies:
  flutter_test:
    sdk: flutter
`;
const ARB = JSON.stringify({ "@@locale": "fr", appTitle: "Jeu" });

test("lib/core ne doit importer ni Flutter ni paquet externe", () => {
  assert.equal(checkImports("lib/core/a.dart", "import 'package:material_ui/material_ui.dart';", "jeu")[0]?.code, "forbiddenImport");
  assert.equal(checkImports("lib/core/a.dart", "import 'dart:math';\nimport 'b.dart';", "jeu").length, 0);
  assert.equal(checkImports("lib/core/a.dart", "import 'dart:ui';", "jeu")[0]?.code, "forbiddenImport");
});

test("les couches respectent ui → game → core", () => {
  assert.equal(checkImports("lib/core/a.dart", "import '../game/g.dart';", "jeu")[0]?.code, "layerViolation");
  assert.equal(checkImports("lib/game/g.dart", "import 'package:jeu/ui/app.dart';", "jeu")[0]?.code, "layerViolation");
  assert.equal(checkImports("lib/ui/s.dart", "import '../game/g.dart';\nimport 'package:jeu/core/a.dart';", "jeu").length, 0);
});

test("dart:io, dart:ffi et les imports conditionnels sont interdits", () => {
  assert.equal(checkImports("lib/ui/a.dart", "import 'dart:io';", "jeu").length, 1);
  assert.equal(checkImports("lib/ui/a.dart", "import 'dart:ffi';", "jeu").length, 1);
  assert.equal(checkImports("lib/ui/a.dart", "import 'stub.dart' if (dart.library.io) 'dart:io';", "jeu").length, 1);
  assert.equal(checkImports("lib/ui/a.dart", "import 'package:http/http.dart';", "jeu")[0]?.code, "forbiddenImport");
});

test("images bitmap, réseau et appels natifs sont détectés, pas les commentaires", () => {
  assert.equal(checkForbiddenApis("lib/ui/a.dart", "Image.asset('x.png')").length, 1);
  assert.equal(checkForbiddenApis("lib/ui/a.dart", "final c = HttpClient();").length, 1);
  assert.equal(checkForbiddenApis("lib/ui/a.dart", "// Image.network(url)\nconst x = 1;").length, 0);
});

test("les chaînes affichées en dur sont refusées, les interpolations acceptées", () => {
  assert.equal(checkHardcodedStrings("lib/ui/a.dart", "Text('Bonjour')").length, 1);
  assert.equal(checkHardcodedStrings("lib/ui/a.dart", "Semantics(label: 'case vide')").length, 1);
  assert.equal(checkHardcodedStrings("lib/ui/a.dart", "Text('$score')\nText('${l10n.title}')\nText('42')").length, 0);
});

test("interpolations contenant des apostrophes : acceptées, sauf texte écrit en dur à l'intérieur", () => {
  const ok = "label: '${l10n.turnLabel(name)}. ${l10n.horses('$a', '$b')}${d == null ? '' : '. ${l10n.die('$d')}'}',";
  assert.deepEqual(checkHardcodedStrings("lib/ui/a.dart", ok), []);
  assert.equal(checkHardcodedStrings("lib/ui/a.dart", "Text('${won ? 'Gagné' : l10n.lost}')").length, 1);
  assert.equal(checkHardcodedStrings("lib/ui/a.dart", "Text('${l10n.die('$d')} points')").length, 1);
});

test("texte en dur après une variable et un échappement ou une interpolation : refusé", () => {
  for (const code of [String.raw`Text("$score\nBravo")`, String.raw`Text("$a\tPoints")`, "Text('$score${x}Bravo')", String.raw`Text('\$score')`, String.raw`Text('\u0042ravo')`])
    assert.equal(checkHardcodedStrings("lib/ui/a.dart", code).length, 1, code);
  assert.deepEqual(checkHardcodedStrings("lib/ui/a.dart", String.raw`Text('$a\n$b\u00a0: \u{1F600}')`), []);
});

test("chaînes d'interpolation jamais affichées : acceptées", () => {
  for (const code of [
    `Text('\${colors["red"]}')`,
    "Text('${state == 'won' ? l10n.won : l10n.lost}')",
    "Text('${'won' != state}')",
    "Text('${DateFormat('dd/MM/yyyy').format(d)}')",
    "Text('${a.split(r'\\')}')\nfinal k = Key('cell');",
  ])
    assert.deepEqual(checkHardcodedStrings("lib/ui/a.dart", code), [], code);
  for (const code of ["Text('${name ?? 'Joueur'}')", "Text('${['Oui', 'Non'][i]}')", "Text('${a.replaceAll('_', 'et')}')"])
    assert.equal(checkHardcodedStrings("lib/ui/a.dart", code).length, 1, code);
});

test("chaîne à triples guillemets : extrait sans guillemets parasites", () => {
  assert.match(checkHardcodedStrings("lib/ui/a.dart", 'Text("""Bonjour""")')[0]!.detail, /« Bonjour »/);
});

test("pubspec : liste blanche, sources git et dependency_overrides", () => {
  const deps = parsePubspecDependencies(`${PUBSPEC}  http: ^1.0.0\n`);
  assert.deepEqual(deps.sections.dev_dependencies?.map((d) => d.name), ["flutter_test", "http"]);
  const dir = project({ "pubspec.yaml": `${PUBSPEC}dependency_overrides:\n  intl: any\n`, "lib/l10n/app_fr.arb": ARB });
  const codes = runStaticChecks({ dir, dartPackage: "jeu", lockedFiles: {}, lockedDirs: {} }).violations.map((v) => v.code);
  assert.ok(codes.includes("dependencySourceNotAllowed"));
  const git = project({ "pubspec.yaml": "dependencies:\n  flutter_riverpod:\n    git: https://x\n", "lib/l10n/app_fr.arb": ARB });
  assert.ok(runStaticChecks({ dir: git, dartPackage: "jeu", lockedFiles: {}, lockedDirs: {} }).violations.some((v) => v.code === "dependencySourceNotAllowed"));
});

test("l'agent ne modifie que lib/ et test/, jamais un fichier verrouillé", () => {
  const v = checkChangedFiles(
    [{ status: "M", path: "pubspec.yaml" }, { status: "M", path: "test/core/a_test.dart" }, { status: "A", path: "linux/x.cc" }, { status: "A", path: "lib/core/b.dart" }],
    { "test/core/a_test.dart": "x" },
    { linux: "y" },
  );
  assert.deepEqual(v.map((x) => x.code), ["changeOutsideAllowedArea", "lockedFileModified", "lockedDirModified"]);
});

test("verrous : empreinte modifiée, fichier supprimé, dossier modifié", () => {
  const dir = project({ "pubspec.yaml": PUBSPEC, "lib/l10n/app_fr.arb": ARB, "test/a_test.dart": "v1", "linux/c.txt": "1" });
  const lockedDirs = { linux: treeHash(join(dir, "linux")) };
  writeFileSync(join(dir, "linux/c.txt"), "2");
  const report = runStaticChecks({ dir, dartPackage: "jeu", lockedFiles: { "test/a_test.dart": sha256("v0"), "gone.dart": "z" }, lockedDirs });
  const codes = report.violations.map((v) => v.code).sort();
  assert.deepEqual(codes, ["lockedDirModified", "lockedFileModified", "missingFile"]);
});

test("chemins interdits, permission réseau et chaînes ARB extraites", () => {
  const dir = project({
    "pubspec.yaml": PUBSPEC,
    "hook/build.dart": "",
    "lib/ui/logo.png": "x",
    "android/app/src/main/AndroidManifest.xml": '<uses-permission android:name="android.permission.INTERNET"/>',
    "lib/l10n/app_fr.arb": JSON.stringify({ "@@locale": "fr", win: "Bravo !", "@win": {} }),
  });
  const report = runStaticChecks({ dir, dartPackage: "jeu", lockedFiles: {}, lockedDirs: {} });
  const codes = report.violations.map((v) => v.code);
  assert.ok(codes.includes("forbiddenPath"));
  assert.ok(codes.includes("networkPermission"));
  assert.deepEqual(report.arbStrings, [{ key: "win", value: "Bravo !" }]);
});

test("les tests désactivés sont refusés, pas les mots « skip » dans une chaîne ou un commentaire", () => {
  assert.equal(checkSkippedTests("test/a_test.dart", "test('x', () {}, skip: true);")[0]?.code, "skippedTest");
  assert.equal(checkSkippedTests("test/a_test.dart", "test('x', () {}, skip : 'plus tard');")[0]?.code, "skippedTest");
  assert.equal(checkSkippedTests("test/a_test.dart", "@Skip('x')\nlibrary;")[0]?.code, "skippedTest");
  assert.equal(checkSkippedTests("test/a_test.dart", "markTestSkipped('x');")[0]?.code, "skippedTest");
  assert.equal(checkSkippedTests("test/a_test.dart", "test('skip: oui', () {}); // skip: non\n/* @Skip */").length, 0);
  assert.equal(checkSkippedTests("test/a_test.dart", "test('x', () { expect(1, 1); });").length, 0);
});

test("runStaticChecks refuse un test désactivé sous test/", () => {
  const dir = project({ "pubspec.yaml": PUBSPEC, "test/core/a_test.dart": "void main() { test('x', () {}, skip: true); }" });
  const report = runStaticChecks({ dir, dartPackage: "jeu", lockedFiles: {}, lockedDirs: {} });
  assert.ok(report.violations.some((v) => v.code === "skippedTest" && v.path === "test/core/a_test.dart"));
});
