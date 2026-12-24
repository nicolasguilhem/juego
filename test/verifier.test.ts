import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluate, parseVerifyOutput } from "../src/pipeline/verifier.ts";
import { verifyOutput } from "./helpers/fakeSandbox.ts";

test("lecture des marqueurs de la vérification", () => {
  const parsed = parseVerifyOutput(verifyOutput({ analyze: 1, test: 0, lcov: "SF:lib/core/a.dart\nDA:1,1\nend_of_record" }));
  assert.equal(parsed.analyze, 1);
  assert.equal(parsed.test, 0);
  assert.match(parsed.lcov, /SF:lib\/core\/a.dart/);
});

test("critère « compile » : les tests peuvent échouer, pas l'analyse", () => {
  const parsed = parseVerifyOutput(verifyOutput({ test: 1 }));
  assert.equal(evaluate(parsed, { analyze: true, tests: "compile" }, []).ok, true);
  assert.equal(evaluate(parseVerifyOutput(verifyOutput({ analyze: 1 })), { analyze: true, tests: "compile" }, []).ok, false);
});

test("critère de couverture : les manques sont décrits pour l'agent", () => {
  const parsed = parseVerifyOutput(verifyOutput({ lcov: "SF:lib/core/a.dart\nDA:1,1\nDA:2,0\nend_of_record" }));
  const result = evaluate(parsed, { analyze: true, tests: "pass", coreCoverage: 100 }, ["lib/core/a.dart"]);
  assert.equal(result.ok, false);
  assert.match(result.failures.join(), /lignes 2/);
});

test("toutes les lignes non couvertes sont listées", () => {
  const lines = Array.from({ length: 40 }, (_, i) => `DA:${i + 1},0`).join("\n");
  const stdout = `@@PUB=0\n@@ANALYZE=0\n@@TEST=0\n@@PUB_LOG\n@@ANALYZE_LOG\n@@TEST_LOG\n@@LCOV\nSF:lib/core/a.dart\n${lines}\nend_of_record\n@@END`;
  const result = evaluate(parseVerifyOutput(stdout), { analyze: true, tests: "pass", coreCoverage: 100 }, ["lib/core/a.dart"]);
  assert.match(result.failures.join(), /, 40\)/);
});
