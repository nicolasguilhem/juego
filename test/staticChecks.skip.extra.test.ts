import { test } from "node:test";
import assert from "node:assert/strict";
import { checkSkippedTests } from "../src/checks/staticChecks.ts";

test("skip détecté malgré // ou /* dans une chaîne", () => {
  assert.equal(checkSkippedTests("t.dart", "test('a//', () {}, skip: true);").length, 1);
  assert.equal(checkSkippedTests("t.dart", "test('a/*', () {}, skip: true);\nfoo('*/');").length, 1);
  assert.equal(checkSkippedTests("t.dart", "// skip: true\ntest('a', () {});").length, 0);
  assert.equal(checkSkippedTests("t.dart", "test('skip: x', () {});").length, 0);
});
