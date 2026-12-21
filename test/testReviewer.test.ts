import { test } from "node:test";
import assert from "node:assert/strict";
import { LlmTestReviewer, MAX_ISSUES, reviewFeedback } from "../src/pipeline/testReviewer.ts";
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

test("relecteur : le prompt couvre validation, propriétés et exclut la machine à états", async () => {
  const calls: Array<{ model: string; messages: unknown[] }> = [];
  await new LlmTestReviewer(fakeLlm([{ compliant: true, issues: [] }], calls)).review("spec", tests);
  const system = JSON.stringify(calls[0]!.messages[0]);
  assert.match(system, /\(D\)/);
  assert.match(system, /Propriétés à vérifier systématiquement/);
  assert.match(system, /cas d'erreur de validation/);
  assert.doesNotMatch(system, /testés dans d'autres étapes/);
});

test("relecteur : conforme si et seulement si aucun point, plafonné", async () => {
  const many = Array.from({ length: MAX_ISSUES + 5 }, (_, i) => `cas ${i}`);
  const bad = await new LlmTestReviewer(fakeLlm([{ compliant: true, issues: many }])).review("spec", tests);
  assert.equal(bad.compliant, false);
  assert.equal(bad.issues.length, MAX_ISSUES);
  const ok = await new LlmTestReviewer(fakeLlm([{ compliant: true, issues: [] }])).review("spec", tests);
  assert.equal(ok.compliant, true);
});

test("relecteur : « non conforme » sans motif reste bloquant", async () => {
  const r = await new LlmTestReviewer(fakeLlm([{ compliant: false, issues: [] }])).review("spec", tests);
  assert.equal(r.compliant, false);
  assert.equal(r.issues.length, 1);
});

test("retour à l'agent : 5 points au plus, lignes tronquées, reste annoncé sans promesse", () => {
  const issues = Array.from({ length: 8 }, (_, i) => `cas ${i} ${"x".repeat(400)}`);
  const fb = reviewFeedback(issues);
  assert.equal(fb.split("\n").filter((l) => l.startsWith("- ")).length, 5);
  assert.match(fb, /Au moins 3 autre\(s\) point\(s\)/);
  assert.ok(fb.split("\n").every((l) => l.length < 340));
  assert.doesNotMatch(reviewFeedback(["cas 1"]), /autre\(s\)/);
});

test("relecteur : prompt indépendant du jeu, API de lib/core transmise, hors périmètre informatif", async () => {
  const calls: Array<{ model: string; messages: unknown[] }> = [];
  const r = new LlmTestReviewer(fakeLlm([{ compliant: true, issues: [], outOfScope: ["L'export PDF relève de l'interface."] }], calls));
  const review = await r.review("Un logiciel de facturation", tests, { coreApi: [{ path: "lib/core/facture.dart", content: "class Facture {}" }] });
  const [system, user] = calls[0]!.messages.map((m) => JSON.stringify(m));
  assert.doesNotMatch(system!, /relance|appareil|joueur|cheval|capture|victoire|partie/i);
  assert.match(system!, /outOfScope/);
  assert.match(user!, /<noyau>[\s\S]*lib\/core\/facture\.dart[\s\S]*class Facture/);
  assert.equal(review.compliant, true);
  assert.deepEqual(review.outOfScope, ["L'export PDF relève de l'interface."]);
});

test("relecteur : sans réponse outOfScope, la liste est vide", async () => {
  const r = await new LlmTestReviewer(fakeLlm([{ compliant: true, issues: [] }])).review("spec", tests);
  assert.deepEqual(r.outOfScope, []);
});
