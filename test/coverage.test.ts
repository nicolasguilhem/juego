import assert from "node:assert/strict";
import { test } from "node:test";
import { coreCoverage, parseLcov } from "../src/checks/coverage.ts";

const LCOV = `SF:/work/jeu/lib/core/code.dart
DA:1,3
DA:2,1
end_of_record
SF:/work/jeu/lib/core/rules.dart
DA:5,0
DA:6,2
end_of_record
SF:/work/jeu/lib/ui/app.dart
DA:1,0
end_of_record
`;

test("lecture lcov et chemins normalisés", () => {
  const files = parseLcov(LCOV);
  assert.equal(files.length, 3);
  assert.equal(files[1]?.path, "lib/core/rules.dart");
  assert.deepEqual(files[1]?.uncoveredLines, [5]);
});

test("100 % exigé sur lib/core seulement, fichiers jamais chargés comptés", () => {
  const files = parseLcov(LCOV);
  const partial = coreCoverage(files, ["lib/core/code.dart", "lib/core/rules.dart"]);
  assert.equal(partial.ok, false);
  assert.equal(partial.percent, 75);
  const full = coreCoverage(parseLcov(LCOV.replace("DA:5,0", "DA:5,1")), ["lib/core/code.dart", "lib/core/rules.dart"]);
  assert.equal(full.ok, true);
  const unloaded = coreCoverage(parseLcov(LCOV.replace("DA:5,0", "DA:5,1")), ["lib/core/code.dart", "lib/core/rules.dart", "lib/core/generator.dart"]);
  assert.equal(unloaded.ok, false);
});

import { hasExecutableCode } from "../src/checks/coverage.ts";

test("un fichier qui ne déclare que des enum n'a pas de code exécutable", () => {
  assert.equal(hasExecutableCode("/// doc\nimport 'a.dart';\nenum GameMode { solo, twoPlayers }\n"), false);
  assert.equal(hasExecutableCode("enum PegColor {\n  red('Rouge'), blue('Bleu');\n  const PegColor(this.label);\n  final String label;\n}\n"), false);
  assert.equal(hasExecutableCode("enum E { a; int get x => 1; }\nint f() => 2;\n"), true);
  assert.equal(hasExecutableCode("class A { int f() { return 1; } }\n"), true);
});
