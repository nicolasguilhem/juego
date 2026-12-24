import assert from "node:assert/strict";
import { test } from "node:test";
import { initialState, stationOf, transition, type FactoryState } from "../src/domain/factoryState.ts";

function apply(state: FactoryState, ...events: Parameters<typeof transition>[1][]): FactoryState {
  return events.reduce((s, e) => {
    const r = transition(s, e);
    assert.ok(r.ok, `transition refusée : ${e.type} depuis ${s.phase}`);
    return r.state;
  }, state);
}

test("parcours nominal : le jeu reste améliorable après le test", () => {
  const s = apply(initialState(), { type: "specReady" }, { type: "specApproved" }, { type: "designReady" }, { type: "designApproved" });
  assert.equal(s.phase, "implementing");
  assert.equal(s.iteration, 1);
  const tested = apply(s, { type: "buildSucceeded" }, { type: "playtestFinished" });
  assert.equal(tested.phase, "feedback");
});

test("un refus à la porte ramène à l'entretien en mode révision avec le motif", () => {
  const s = apply(initialState(), { type: "specReady" }, { type: "specRejected", reason: "les niveaux" });
  assert.equal(s.phase, "specInterview");
  assert.equal(s.revision, true);
  assert.equal(s.lastReason, "les niveaux");
});

test("les retours de l'enfant relancent une itération de fabrication", () => {
  const s = apply(initialState(), { type: "specReady" }, { type: "specApproved" }, { type: "designReady" }, { type: "designApproved" }, { type: "buildSucceeded" }, { type: "playtestFinished" }, { type: "changesChosen", changes: ["plus de couleurs"] });
  assert.equal(s.phase, "implementing");
  assert.equal(s.iteration, 2);
});

test("un événement invalide est refusé explicitement et ne change rien", () => {
  const s = initialState();
  const r = transition(s, { type: "buildSucceeded" });
  assert.equal(r.ok, false);
  if (!r.ok) assert.deepEqual(r.error, { kind: "eventNotAllowed", phase: "specInterview", event: "buildSucceeded" });
  const empty = transition(apply(s, { type: "specReady" }, { type: "specApproved" }, { type: "designReady" }, { type: "designApproved" }, { type: "buildSucceeded" }, { type: "playtestFinished" }), { type: "changesChosen", changes: [] });
  assert.equal(empty.ok, false);
});

test("un blocage passe par l'adulte puis reprend la fabrication", () => {
  const s = apply(initialState(), { type: "specReady" }, { type: "specApproved" }, { type: "designReady" }, { type: "designApproved" }, { type: "buildFailed", report: "r" });
  assert.equal(s.phase, "needsAdult");
  assert.equal(apply(s, { type: "adultResolved" }).phase, "implementing");
});

test("chaque phase appartient à une station du tapis roulant", () => {
  assert.equal(stationOf("specGate"), "valide-idee");
  assert.equal(stationOf("needsAdult"), "fabrication");
  assert.equal(stationOf("feedback"), "test");
});

test("une question pendant la fabrication suspend puis reprend la même itération", () => {
  const s = apply(initialState(), { type: "specReady" }, { type: "specApproved" }, { type: "designReady" }, { type: "designApproved" }, { type: "clarificationNeeded" });
  assert.equal(s.phase, "buildClarification");
  assert.equal(stationOf(s.phase), "fabrication");
  const back = apply(s, { type: "clarificationsAnswered" });
  assert.equal(back.phase, "implementing");
  assert.equal(back.iteration, 1);
});
