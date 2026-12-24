export type FailureKind = "tool" | "config" | "network" | "code" | "unknown";

export interface ExportFailure {
  kind: FailureKind;
  /** Raison, en français, destinée au parent. */
  message: string;
  /** Ce que le parent peut faire. */
  advice: string;
  /** Sortie technique, sans secret. */
  technical: string;
}

export class ExportError extends Error {
  constructor(
    readonly kind: FailureKind,
    message: string,
    readonly advice: string,
    readonly technical = "",
  ) {
    super(message);
  }
}

/** Traduit la sortie d'un outil en raison compréhensible et en conseil. */
export function explain(output: string, what: string): ExportError {
  const make = (kind: FailureKind, message: string, advice: string) => new ExportError(kind, message, advice, output);
  if (/No Android SDK|Unable to locate Android SDK|ANDROID_HOME|licen[cs]es? .*not.*accepted|JAVA_HOME|Visual Studio toolchain|suitable Visual Studio|CMake is required|No development certificates|xcodebuild: error/i.test(output))
    return make("tool", `Il manque un outil pour ${what}.`, "Lance « flutter doctor » sur la machine qui construit et installe ce qu'il signale (voir docs/installation.md).");
  if (/Bad credentials|HTTP 401|HTTP 403|Authentication failed|Permission to .* denied|Resource not accessible|Repository not found/i.test(output))
    return make("config", "GitHub refuse l'accès.", "Vérifie le dépôt dans la configuration et les droits du jeton (contenu et Actions en écriture, fichiers de workflow).");
  if (/SocketException|Could not resolve|Failed host lookup|Connection (refused|reset|timed out)|Network is unreachable|UnknownHostException/i.test(output))
    return make("network", "La connexion Internet a manqué pendant la préparation.", "Vérifie la connexion puis relance.");
  if (/\blib[\\/][\w\\/]+\.dart:\d+:\d+/.test(output))
    return make("code", `Le code du jeu ne compile pas pour ${what}.`, "Demande une amélioration du jeu (l'agent réécrira le code), ou montre le détail technique à un développeur.");
  return make("unknown", `La préparation pour ${what} a échoué.`, "Regarde le détail technique puis relance ; « juego diagnostic » aide à trouver un outil manquant.");
}
