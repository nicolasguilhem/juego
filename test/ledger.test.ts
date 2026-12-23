import assert from "node:assert/strict";
import { test } from "node:test";
import { PointLedger } from "../src/pipeline/ledger.ts";
import type { Project } from "../src/storage/projectStore.ts";
import { makeTempDir } from "./helpers/tmp.ts";

const ledger = () => PointLedger.load({ root: makeTempDir("juego-registre-") } as Project, "2a");

test("registre : un point absent n'est corrigé que si le relecteur le déclare", () => {
  const l = ledger();
  l.apply(["cas 1 absent", "cas 2 absent"]);
  assert.equal(l.apply(["cas 3 absent"]), 0);
  assert.equal(l.open().length, 3);
  assert.equal(l.apply(["cas 3 absent"], [], [1]), 1);
  assert.deepEqual(l.open().map((p) => p.id), [2, 3]);
});

test("registre : un point repris prend sa dernière formulation, une autre remarque sous le même repère devient un nouveau point", () => {
  const l = ledger();
  l.apply(["cas 2 et 3 absents"]);
  l.apply(["[P1] cas 3 attend « perdu », la spécification dit « gagné »"]);
  assert.equal(l.open()[0]!.text, "cas 3 attend « perdu », la spécification dit « gagné »");
  l.apply(["[P1] cas 7 absent"]);
  assert.deepEqual(l.open().map((p) => p.id), [1, 2]);
});

test("registre : un point déjà tranché garde la réponse de l'enfant avec la nouvelle remarque", () => {
  const l = ledger();
  l.apply(["Égalité non définie"]);
  l.recordAnswers([{ id: 1, answer: "On rejoue" }]);
  l.apply(["[P1] le test attend encore « perdu »"]);
  assert.match(l.open()[0]!.text, /attend encore[\s\S]*On rejoue/);
});
