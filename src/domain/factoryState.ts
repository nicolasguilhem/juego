/**
 * Machine à états de juego.
 *
 * Seuls deux types d'acteurs font avancer juego : l'enfant (aux portes de
 * validation) et les contrôles déterministes. Aucun LLM ne déclenche
 * directement une transition : il produit des artefacts, l'orchestrateur décide.
 */

export const PHASES = [
  "specInterview",
  "specGate",
  "designInterview",
  "designGate",
  "implementing",
  "buildClarification",
  "needsAdult",
  "playtest",
  "feedback",
  "done",
] as const;

export type Phase = (typeof PHASES)[number];

export type FactoryEvent =
  | { type: "specReady" }
  | { type: "specApproved" }
  | { type: "specRejected"; reason: string }
  | { type: "designReady" }
  | { type: "designApproved" }
  | { type: "designRejected"; reason: string }
  | { type: "buildSucceeded" }
  | { type: "buildFailed"; report: string }
  | { type: "adultResolved" }
  | { type: "clarificationNeeded" }
  | { type: "clarificationsAnswered" }
  | { type: "playtestFinished" }
  | { type: "changesChosen"; changes: string[] }
  | { type: "gameFinished" };

export interface FactoryState {
  readonly phase: Phase;
  /** Vrai quand la phase d'entretien reprend après un refus à une porte. */
  readonly revision: boolean;
  /** Motif du dernier refus ou rapport d'échec, affiché à l'interviewer ou à l'adulte. */
  readonly lastReason?: string;
  /** Numéro d'itération de fabrication (1 = première version). */
  readonly iteration: number;
  /** Phase où reprendre après une intervention d'adulte. */
  readonly resumeAfterAdult?: Phase;
}

export type TransitionError = {
  readonly kind: "eventNotAllowed";
  readonly phase: Phase;
  readonly event: FactoryEvent["type"];
};

export type TransitionResult =
  | { ok: true; state: FactoryState }
  | { ok: false; error: TransitionError };

export function initialState(): FactoryState {
  return { phase: "specInterview", revision: false, iteration: 0 };
}

/**
 * Applique un événement. Un événement non accepté dans la phase courante est
 * refusé explicitement : l'état n'est jamais modifié silencieusement.
 */
export function transition(state: FactoryState, event: FactoryEvent): TransitionResult {
  const next = nextState(state, event);
  if (next === undefined) {
    return { ok: false, error: { kind: "eventNotAllowed", phase: state.phase, event: event.type } };
  }
  return { ok: true, state: next };
}

function nextState(s: FactoryState, e: FactoryEvent): FactoryState | undefined {
  switch (s.phase) {
    case "specInterview":
      if (e.type === "specReady") return { ...s, phase: "specGate", lastReason: undefined };
      return undefined;
    case "specGate":
      if (e.type === "specApproved") return { ...s, phase: "designInterview", revision: false, lastReason: undefined };
      if (e.type === "specRejected") return { ...s, phase: "specInterview", revision: true, lastReason: e.reason };
      return undefined;
    case "designInterview":
      if (e.type === "designReady") return { ...s, phase: "designGate", lastReason: undefined };
      return undefined;
    case "designGate":
      if (e.type === "designApproved")
        return { ...s, phase: "implementing", revision: false, lastReason: undefined, iteration: s.iteration + 1 };
      if (e.type === "designRejected") return { ...s, phase: "designInterview", revision: true, lastReason: e.reason };
      return undefined;
    case "implementing":
      if (e.type === "buildSucceeded") return { ...s, phase: "playtest", lastReason: undefined };
      if (e.type === "buildFailed")
        return { ...s, phase: "needsAdult", lastReason: e.report, resumeAfterAdult: "implementing" };
      if (e.type === "clarificationNeeded") return { ...s, phase: "buildClarification", lastReason: undefined };
      return undefined;
    case "buildClarification":
      if (e.type === "clarificationsAnswered") return { ...s, phase: "implementing" };
      return undefined;
    case "needsAdult":
      if (e.type === "adultResolved")
        return { ...s, phase: s.resumeAfterAdult ?? "implementing", resumeAfterAdult: undefined, lastReason: undefined };
      return undefined;
    case "playtest":
      if (e.type === "playtestFinished") return { ...s, phase: "feedback" };
      return undefined;
    case "feedback":
      if (e.type === "changesChosen" && e.changes.length > 0)
        return { ...s, phase: "implementing", iteration: s.iteration + 1, lastReason: undefined };
      if (e.type === "gameFinished") return { ...s, phase: "done" };
      return undefined;
    case "done":
      return undefined;
  }
}

/** Libellés des six stations du tapis roulant, dans le vocabulaire de l'enfant. */
export const STATIONS: ReadonlyArray<{ id: string; label: string; phases: Phase[] }> = [
  { id: "idee", label: "Mon idée", phases: ["specInterview"] },
  { id: "valide-idee", label: "Je valide", phases: ["specGate"] },
  { id: "style", label: "Mon style", phases: ["designInterview"] },
  { id: "valide-style", label: "Je valide", phases: ["designGate"] },
  { id: "fabrication", label: "Fabrication", phases: ["implementing", "buildClarification", "needsAdult"] },
  { id: "test", label: "Je teste et j'améliore", phases: ["playtest", "feedback", "done"] },
];

/**
 * Station affichée pour un projet. À partir de la version 2, la fabrication d'une
 * amélioration (question et appel à un adulte compris) reste dans « Je teste et
 * j'améliore ».
 */
export function stationOf(phase: Phase, iteration = 0): string {
  if (iteration > 1 && STATIONS.find((st) => st.id === "fabrication")!.phases.includes(phase)) return "test";
  const station = STATIONS.find((st) => st.phases.includes(phase));
  return station ? station.id : "idee";
}
