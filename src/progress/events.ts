import { EventEmitter } from "node:events";
import type { AgentEvent } from "../agent/opencode.ts";

export type ProgressEvent =
  | { type: "stepStarted"; stepId: string; kidLabel: string; index: number; total: number }
  | { type: "attempt"; stepId: string; attempt: number; maxAttempts: number }
  | { type: "agentActivity"; stepId: string; kidMessage: string; technical: string }
  | { type: "checking"; stepId: string; kidMessage: string }
  | { type: "checkResult"; stepId: string; ok: boolean; kidMessage: string; details: string[] }
  | { type: "stepCompleted"; stepId: string }
  | { type: "building"; kidMessage: string }
  | { type: "buildReady"; path: string }
  | { type: "needsAdult"; kidMessage: string; report: string }
  | { type: "clarification"; kidMessage: string }
  | { type: "gameClosed"; exitCode: number }
  | { type: "info"; kidMessage: string };

export class ProgressBus extends EventEmitter {
  emitProgress(event: ProgressEvent): void {
    this.emit("progress", event);
  }
  onProgress(listener: (event: ProgressEvent) => void): () => void {
    this.on("progress", listener);
    return () => this.off("progress", listener);
  }
}

/**
 * Traduit une activité de l'agent en phrase d'enfant, par gabarits
 * déterministes : aucun appel LLM n'est nécessaire pour l'avancement.
 */
export function kidMessageForAgentEvent(event: AgentEvent): string | undefined {
  if (event.kind === "error") return "Oups, une petite erreur. Je la répare !";
  if (event.kind !== "tool") return undefined;
  const target = event.target ?? "";
  if (/flutter\s+test/.test(target)) return "Je vérifie que tout marche";
  if (/flutter\s+analyze/.test(target)) return "Je relis mon travail";
  if (/pub\s+get/.test(target)) return "Je prépare mes outils";
  if (/lib\/core\//.test(target)) return "J'écris les règles du jeu";
  if (/lib\/game\//.test(target)) return "Je prépare l'enchaînement de la partie";
  if (/lib\/ui\/widgets\//.test(target)) return "Je dessine les pièces du jeu";
  if (/lib\/ui\/screens\//.test(target)) return "Je construis les écrans";
  if (/app_fr\.arb/.test(target)) return "J'écris les textes du jeu";
  if (/^test\/|\/test\//.test(target)) return "J'écris des vérifications";
  if (/^(read|glob|grep|list)$/i.test(event.tool)) return "Je regarde où j'en suis";
  if (/^(edit|write|patch)$/i.test(event.tool)) return "J'écris du code";
  return undefined;
}

export const CHECK_MESSAGES = {
  staticChecks: "Je vérifie que ton jeu respecte toutes les règles de juego",
  network: "Je vérifie que ton jeu ne parle jamais à Internet",
  guardian: "Je relis tous les textes du jeu",
  verify: "Je teste le jeu dans un atelier tout propre",
  rejected: "Ce n'est pas encore parfait, je recommence",
  passed: "Cette étape est réussie !",
} as const;
