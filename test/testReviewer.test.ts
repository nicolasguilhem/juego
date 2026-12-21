import { test } from "node:test";
import assert from "node:assert/strict";
import { LlmTestReviewer } from "../src/pipeline/testReviewer.ts";
import { fakeLlm } from "./helpers/fakeLlm.ts";

const tests = [{ path: "test/core/a_test.dart", content: "void main() {}" }];

test("relecteur : périmètre noyau, liste fixe, machine à états et interface exclues", async () => {
  const calls: Array<{ model: string; messages: unknown[] }> = [];
  const r = new LlmTestReviewer(fakeLlm([{ compliant: true, issues: [] }], calls));
  await r.review("spec", tests);
  const system = JSON.stringify(calls[0]!.messages[0]);
  assert.match(system, /PÉRIMÈTRE/);
  assert.match(system, /machine à états/);
  assert.match(system, /LISTE DE CONTRÔLE FIXE/);
});

test("relecteur : conforme si et seulement si aucun point, 6 points au plus", async () => {
  const many = Array.from({ length: 9 }, (_, i) => `cas ${i}`);
  const r = new LlmTestReviewer(fakeLlm([{ compliant: true, issues: many }]));
  const bad = await r.review("spec", tests);
  assert.equal(bad.compliant, false);
  assert.equal(bad.issues.length, 6);
  const ok = await new LlmTestReviewer(fakeLlm([{ compliant: false, issues: [] }])).review("spec", tests);
  assert.equal(ok.compliant, true);
});

import { reviewFeedback } from "../src/pipeline/fabrication.ts";

test("retour à l'agent : 5 points au plus, lignes tronquées, reste annoncé", () => {
  const issues = Array.from({ length: 8 }, (_, i) => `cas ${i} ${"x".repeat(400)}`);
  const fb = reviewFeedback(issues);
  assert.equal(fb.split("\n").filter((l) => l.startsWith("- ")).length, 5);
  assert.match(fb, /3 autre\(s\) point\(s\)/);
  assert.ok(fb.split("\n").every((l) => l.length < 340));
  assert.doesNotMatch(reviewFeedback(["cas 1"]), /autre\(s\)/);
});
