import { randomBytes } from "node:crypto";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type FactoryConfig, ROLE_TIERS, defaultConfigPath, readRawConfig, saveConfig } from "../config.ts";
import { STATIONS, stationOf } from "../domain/factoryState.ts";
import { BusyError, Factory } from "../factory.ts";
import { lexiconCheck } from "../guardrails/guardian.ts";
import { NodeCommandRunner } from "../process/runner.ts";
import type { ProgressEvent } from "../progress/events.ts";
import type { JournalEntry } from "../storage/projectStore.ts";
import { createGamesServer } from "./games.ts";
import { ParentAuth, ParentAuthError } from "./parentAuth.ts";

const PAGE_PATH = join(dirname(fileURLToPath(import.meta.url)), "page.html");
const MAX_BODY = 64 * 1024;

/**
 * Interface locale de juego. N'écoute que sur 127.0.0.1 (sauf option `lan`,
 * qui l'ouvre au réseau local en IPv4), refuse les en-têtes
 * Host inattendus (protection contre le DNS rebinding) et exige un jeton
 * propre à chaque lancement pour toute action (protection contre les requêtes
 * forgées depuis une autre page du navigateur).
 */
export interface ServerOptions {
  /** Ouvre l'interface aux autres appareils du réseau local. */
  lan?: boolean;
  /** Port des versions web des jeux ; par défaut le port de l'interface + 1. */
  gamesPort?: number;
  /** Code parent ; par défaut `~/.juego/parent.json`. */
  auth?: ParentAuth;
  /** Fichier de configuration modifiable depuis l'espace parent. */
  configPath?: string;
  /** Construit juego après un changement de configuration. */
  createFactory?: (config: FactoryConfig) => Factory;
}

const NOT_CONFIGURED = "Juego n'est pas encore configuré : un adulte doit le faire dans l'onglet Configuration.";

/**
 * `factory` est null tant que la configuration n'existe pas : seul l'espace
 * parent est alors utilisable, pour la créer.
 */
export function startServer(
  initialFactory: Factory | null,
  port: number,
  options: ServerOptions = {},
): Promise<{ close: () => Promise<void> }> {
  const token = randomBytes(24).toString("hex");
  const auth = options.auth ?? new ParentAuth();
  const configPath = options.configPath ?? defaultConfigPath();
  const createFactory = options.createFactory ?? ((config: FactoryConfig) => new Factory(config, new NodeCommandRunner()));
  let factory: Factory | null = null;
  let detach: (() => void) | undefined;
  const clients = new Set<ServerResponse>();
  /** Tâche en cours par projet ; la page s'en sert pour montrer le bon indicateur après un rechargement. */
  const running = new Map<string, Task>();

  const useFactory = (next: Factory) => {
    detach?.();
    factory = next;
    detach = next.bus.onProgress((event) => {
      // Le flux n'exige ni jeton ni session : il ne porte jamais de détail technique (le parent les lit dans le fil).
      const payload = `data: ${JSON.stringify(kidView(event as unknown as Record<string, unknown>))}\n\n`;
      for (const client of clients) client.write(payload);
    });
  };
  if (initialFactory) useFactory(initialFactory);
  const need = (): Factory => {
    if (!factory) throw new HttpError(503, NOT_CONFIGURED);
    return factory;
  };

  /** Lance une tâche longue en arrière-plan, une seule à la fois par projet. */
  const background = (slug: string, task: () => Promise<unknown>) => {
    const owner = need();
    running.set(slug, "fabrication");
    task()
      .catch((error: Error) =>
        owner.bus.emitProgress({ type: "needsAdult", kidMessage: "Quelque chose s'est mal passé. Appelle un adulte !", report: error.message }),
      )
      .finally(() => running.delete(slug));
  };

  /** Occupe le projet le temps d'une requête : un second envoi reçoit un refus. */
  const during = async <T>(slug: string, kind: Task, task: () => Promise<T>): Promise<T> => {
    running.set(slug, kind);
    try {
      return await task();
    } finally {
      running.delete(slug);
    }
  };

  const parentSession = (req: IncomingMessage): string | undefined => {
    const header = req.headers["x-juego-parent"];
    return typeof header === "string" ? header : undefined;
  };
  const isParent = (req: IncomingMessage) => auth.isValid(parentSession(req));
  const requireParent = (req: IncomingMessage) => {
    if (!isParent(req)) throw new HttpError(401, "L'espace parent est verrouillé.");
  };

  const server = createServer(async (req, res) => {
    try {
      if (!isLocalHost(req.headers.host, port, options.lan ? lanAddresses() : [])) return send(res, 403, "Accès refusé");
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
      const parts = url.pathname.split("/").filter(Boolean);

      if (req.method === "GET" && url.pathname === "/") {
        const html = readFileSync(PAGE_PATH, "utf8").replace("__TOKEN__", token);
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; frame-src 'self'",
          "Cache-Control": "no-store",
        });
        return res.end(html);
      }
      if (req.method === "GET" && url.pathname === "/api/evenements") {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
        clients.add(res);
        req.on("close", () => clients.delete(res));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/etat") {
        return json(res, 200, { configured: factory !== null, parentCodeSet: auth.isSet(), parentUnlocked: isParent(req) });
      }
      if (req.method === "GET" && url.pathname === "/api/projets") {
        if (!factory) return json(res, 200, { stations: STATIONS, projects: [], configured: false });
        const projects = factory.store.list().map((slug) => {
          // La liste n'en met qu'un en file à la fois ; relue régulièrement, elle passe ensuite au suivant.
          if (gamesListening && !need().isPreparingWeb()) need().ensureWeb(slug);
          const meta = need().store.open(slug).readMeta();
          const last = meta.builds[meta.builds.length - 1];
          return { slug, name: meta.name, phase: meta.state.phase, station: stationOf(meta.state.phase, meta.state.iteration), iteration: meta.state.iteration, running: running.has(slug), ...webInfo(slug, req), lastBuild: last ? { iteration: last.iteration, createdAt: last.createdAt } : null };
        });
        return json(res, 200, { stations: STATIONS, projects, configured: true });
      }
      if (parts[0] === "api" && parts[1] === "projets" && parts[2] && req.method === "GET") {
        const slug = parts[2];
        if (parts[3] === "maquettes") {
          const path = need().mockupPath(slug);
          if (!existsSync(path)) return send(res, 404, "Pas encore de maquettes");
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:",
            "Cache-Control": "no-store",
          });
          return res.end(readFileSync(path));
        }
        if (parts[3] === "avancement") return json(res, 200, progressOf(need(), slug, running.has(slug), isParent(req)));
        if (gamesListening) need().ensureWeb(slug);
        const webError = isParent(req) ? need().webError(slug) : undefined;
        return json(res, 200, { ...need().readSnapshot(slug), running: running.has(slug), task: running.get(slug), ...webInfo(slug, req), webError, exportState: need().exportKidState(slug) });
      }

      if (req.method !== "POST") return send(res, 404, "Introuvable");
      if (req.headers["x-juego-token"] !== token) return send(res, 403, "Jeton invalide");
      const body = await readJson(req);

      // Seule réponse binaire : l'archive d'un jeu emballé, réservée à la session parent.
      if (parts[1] === "parent" && parts[2] === "projets" && parts[3] && parts.slice(4).join("/") === "export/telecharger") {
        requireParent(req);
        const { path, file } = need().exportDownload(parts[3], body.target);
        res.writeHead(200, {
          "Content-Type": file.endsWith(".zip") ? "application/zip" : "application/gzip",
          "Content-Disposition": `attachment; filename="${file}"`,
          "Content-Length": statSync(path).size,
          "Cache-Control": "no-store",
        });
        return createReadStream(path).on("error", () => res.destroy()).pipe(res);
      }

      if (parts[0] === "api" && parts[1] === "parent") {
        const result = await parentRoute(parts.slice(2), req, body);
        return json(res, result.status ?? 200, result.body);
      }

      if (url.pathname === "/api/projets") {
        const name = String(body.name ?? "").trim().slice(0, 40);
        if (!name) return json(res, 400, { error: "Donne un nom à ton jeu." });
        const verdict = lexiconCheck(name);
        if (verdict && verdict.decision !== "accept") return json(res, 400, { error: verdict.kidMessage ?? "Choisis un autre nom." });
        const project = await need().createProject(name);
        return json(res, 201, { slug: project.readMeta().slug });
      }

      if (parts[0] !== "api" || parts[1] !== "projets" || !parts[2]) return send(res, 404, "Introuvable");
      const slug = parts[2];
      const action = parts.slice(3).join("/");
      // Une demande d'emballage ne touche pas au jeu : elle passe même pendant une autre tâche.
      if (action === "emporter") {
        need().requestExport(slug);
        return json(res, 200, { ok: true });
      }
      if (running.has(slug)) return json(res, 409, { error: "Juego travaille déjà sur ce jeu." });
      // Seule une session parent ouverte avec le code vaut « un adulte est là ».
      const adultPresent = body.adultPresent === true && isParent(req);
      const f = need();

      switch (action) {
        case "idee/message":
          return json(res, 200, await f.specMessage(slug, String(body.text ?? "")));
        case "idee/terminer":
          return json(res, 200, await f.specDraft(slug));
        case "idee/porte":
          await f.specGate(slug, { approved: body.approved === true, reason: str(body.reason), detail: str(body.detail), adultPresent });
          return json(res, 200, { ok: true });
        case "style/message":
          return json(res, 200, await f.designMessage(slug, String(body.text ?? "")));
        case "style/terminer":
          return json(res, 200, await f.designDraft(slug));
        case "style/porte":
          await f.designGate(slug, { approved: body.approved === true, reason: str(body.reason), detail: str(body.detail), adultPresent });
          return json(res, 200, { ok: true });
        case "fabriquer":
          background(slug, () => f.fabricate(slug));
          return json(res, 202, { started: true });
        case "retours/sondage":
          return json(res, 200, await during(slug, "survey", () => f.feedbackSubmit(slug, body.survey)));
        case "retours/choix":
        {
          const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
          const applied = await during(slug, "apply", () => f.feedbackChoose(slug, ids, adultPresent));
          // Sans attente entre les deux : le projet reste occupé jusqu'à la fin de la fabrication.
          if (applied.ok) background(slug, () => f.fabricate(slug));
          return json(res, 200, applied);
        }
        case "retours/oublier":
          f.feedbackForget(slug, String(body.id ?? ""));
          return json(res, 200, { ok: true });
        default:
          return send(res, 404, "Introuvable");
      }
    } catch (error) {
      if (error instanceof HttpError || error instanceof ParentAuthError) return json(res, error.status, { error: error.message });
      if (error instanceof BusyError) return json(res, 409, { error: error.message });
      json(res, 400, { error: (error as Error).message });
    }
  });

  /** Routes de l'espace parent : jeton de page et session parent exigés (sauf pour ouvrir la session). */
  async function parentRoute(parts: string[], req: IncomingMessage, body: Record<string, any>): Promise<{ status?: number; body: unknown }> {
    const action = parts.join("/");
    switch (action) {
      case "code": {
        const session = await auth.setInitial(String(body.code ?? ""), String(body.setup ?? ""));
        return { status: 201, body: { session } };
      }
      case "connexion":
        return { body: { session: await auth.login(String(body.code ?? "")) } };
      case "deconnexion":
        auth.logout(parentSession(req));
        return { body: { ok: true } };
    }
    requireParent(req);
    switch (action) {
      case "code/changer":
        await auth.change(String(body.old ?? ""), String(body.code ?? ""));
        return { body: { session: await auth.login(String(body.code ?? "")) } };
      case "config":
        return { body: { path: configPath, exists: existsSync(configPath), config: readRawConfig(configPath), keys: keyStatus(), roles: ROLE_TIERS } };
      case "config/enregistrer": {
        if (running.size > 0) throw new HttpError(409, "Juego travaille : attends la fin de la fabrication.");
        // Ces constructions démarrent aussi toutes seules, sans fabrication en cours.
        if (factory?.isExporting()) throw new HttpError(409, "Un jeu s'emballe : attends que ce soit fini.");
        if (factory?.isPreparingWeb()) throw new HttpError(409, "Une version web se prépare : attends qu'elle soit finie.");
        const config = saveConfig(body.config, configPath);
        useFactory(createFactory(config));
        return { body: { ok: true, keys: keyStatus() } };
      }
      case "diagnostic":
        return { body: { checks: await need().doctor() } };
      case "installer":
        return { body: { done: await need().installSandboxAccess() } };
    }
    if (parts[0] === "projets" && parts[1] && parts[2]) {
      const slug = parts[1];
      if (parts[2] === "export") {
        if (parts[3] === "valider") {
          // La construction continue en arrière-plan ; son résultat se lit ensuite dans l'état.
          void need().exportGame(slug, body.target).catch((error: Error) => console.log(`Emballage de ${slug} : ${error.message}`));
          return { status: 202, body: { started: true } };
        }
        return { body: await need().exportOverview(slug) };
      }
      if (running.has(slug)) throw new HttpError(409, "Juego travaille déjà sur ce jeu.");
      if (parts[2] === "reprendre") {
        need().resumeAfterAdult(slug);
        return { body: { ok: true } };
      }
      if (parts[2] === "web") {
        need().retryWeb(slug);
        return { body: { ok: true } };
      }
      if (parts[2] === "brouillon") {
        if (parts[3] === "corriger") return { body: await need().specRepair(slug) };
        return { body: need().specRejectedDraft(slug) ?? { markdown: null, issues: [] } };
      }
      if (parts[2] === "supprimer") {
        // La construction en cours écrirait dans le dossier supprimé.
        if (need().isPreparingWeb(slug)) throw new HttpError(409, "La version web se prépare : attends qu'elle soit finie.");
        if (need().isExporting(slug)) throw new HttpError(409, "Ce jeu s'emballe : attends que ce soit fini.");
        need().store.remove(slug);
        return { body: { ok: true } };
      }
    }
    throw new HttpError(404, "Introuvable");
  }

  /** Pour chaque fournisseur : la variable d'environnement qui porte la clé est-elle présente ? */
  function keyStatus(): Record<string, boolean> {
    const raw = readRawConfig(configPath) as { llm?: { providers?: Array<{ id?: string; apiKeyEnv?: string }> } } | null;
    const status: Record<string, boolean> = {};
    for (const provider of raw?.llm?.providers ?? []) {
      if (provider.id && provider.apiKeyEnv) status[provider.id] = Boolean(process.env[provider.apiKeyEnv]);
    }
    return status;
  }

  const wantedGamesPort = options.gamesPort ?? port + 1;
  /* Port réellement ouvert : un autre que celui voulu s'il était occupé. */
  let gamesPort = wantedGamesPort;
  const host = options.lan ? "0.0.0.0" : "127.0.0.1";
  const games = createGamesServer(
    (slug) => factory?.webDir(slug),
    (name) => isLocalHost(name, gamesPort, options.lan ? lanAddresses() : []),
  );
  let gamesListening = false;

  /** Version navigateur d'un jeu : son adresse, et si elle est en retard sur le jeu ou en préparation. */
  function webInfo(slug: string, req: IncomingMessage) {
    if (!gamesListening || !factory) return {};
    const webBuilding = factory.isPreparingWeb(slug);
    const version = factory.webVersion(slug);
    if (!version) return { webBuilding };
    const asked = String(req.headers.host).split(":")[0]!;
    return { webBuilding, webUrl: `http://${asked}:${gamesPort}/${slug}/`, webOutdated: !version.latest, webIteration: version.iteration };
  }

  return new Promise((resolve) => {
    const ready = () =>
      server.listen(port, host, () =>
        resolve({
          close: () =>
            new Promise<void>((done) => {
              for (const client of clients) client.end();
              games.close();
              games.closeAllConnections();
              server.close(() => done());
              server.closeAllConnections();
            }),
        }),
      );
    // Port des jeux occupé : un des suivants, sinon n'importe quel port libre, pour que l'enfant puisse toujours tester.
    const candidates = [0, 1, 2, 3, 4, 5].map((i) => wantedGamesPort + i).filter((p) => p !== port && p <= 65535);
    candidates.push(0);
    const listen = (index: number) => {
      const listening = () => {
        games.off("error", unavailable);
        gamesPort = (games.address() as AddressInfo).port;
        gamesListening = true;
        // Une erreur plus tardive est seulement signalée : `ready` ne doit pas être rappelé.
        games.on("error", (error) => console.log(`Serveur des jeux : ${error.message}`));
        ready();
      };
      const unavailable = (error: Error) => {
        games.off("listening", listening);
        console.log(`Port des jeux ${candidates[index]} indisponible : ${error.message}`);
        if (index + 1 < candidates.length) listen(index + 1);
        else ready();
      };
      games.once("error", unavailable);
      games.once("listening", listening);
      games.listen(candidates[index], host);
    };
    listen(0);
  });
}

class HttpError extends Error {
  constructor(
    readonly status: 401 | 404 | 409 | 503,
    message: string,
  ) {
    super(message);
  }
}

type Task = "survey" | "apply" | "fabrication";

const MAX_FEED = 500;

/** Avancement d'un projet : stations, étapes validées, versions, derniers événements et motif de blocage. */
function progressOf(factory: Factory, slug: string, running: boolean, parent: boolean) {
  const project = factory.store.open(slug);
  const meta = project.readMeta();
  const shown = new Set(["phase", "stepMerged", "build", "gate", "gameLaunched", "gameClosed", "feedbackApplied", "paused", "stepFailed", "specRejected"]);
  const journal = project.readJournal();
  const events = journal
    .filter((entry) => shown.has(entry.kind))
    .slice(-60)
    .map(({ at, kind, ...rest }) => ({ at, kind, ...(parent ? rest : { phase: rest.phase, step: rest.step }) }));
  return {
    slug,
    name: meta.name,
    phase: meta.state.phase,
    station: stationOf(meta.state.phase, meta.state.iteration),
    iteration: meta.state.iteration,
    completedSteps: meta.completedSteps,
    builds: meta.builds.map((b) => ({ iteration: b.iteration, platform: b.platform, createdAt: b.createdAt, commit: b.commit.slice(0, 8) })),
    needsAdult: meta.state.phase === "needsAdult",
    // Le rapport technique n'est montré qu'à une session parent.
    report: parent && meta.state.phase === "needsAdult" ? (meta.state.lastReason ?? "") : undefined,
    running,
    events,
    // Fil complet de la fabrication, relu dans le journal : le détail technique est réservé au parent.
    step: currentStep(journal),
    feed: journal
      .filter((entry) => entry.kind === "progress" && entry.event)
      .slice(-MAX_FEED)
      .map((entry) => ({ at: entry.at, event: parent ? entry.event : kidView(entry.event as Record<string, unknown>) })),
  };
}

/** Étape du plan où en est la dernière fabrication, lue dans tout le journal (le fil est tronqué). */
function currentStep(journal: JournalEntry[]) {
  let step: { index: number; total: number; kidLabel: string; done: boolean } | undefined;
  for (const entry of journal) {
    if (entry.kind === "fabricationStarted") step = undefined;
    if (entry.kind !== "progress") continue;
    const event = entry.event as ProgressEvent;
    if (event.type === "stepStarted") step = { index: event.index, total: event.total, kidLabel: event.kidLabel, done: false };
    else if (event.type === "stepCompleted" && step) step.done = true;
    else if (event.type === "buildReady" && step) step = { ...step, index: step.total, done: true };
  }
  return step;
}

/** Retire d'un événement de progression les détails techniques (rapports, sorties de commandes). */
function kidView(event: Record<string, unknown>): Record<string, unknown> {
  const { technical: _t, details: _d, report: _r, path: _p, ...rest } = event;
  return rest;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.slice(0, 500) : undefined;
}

function readJson(req: IncomingMessage): Promise<Record<string, any>> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error("Message trop long."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, any>);
      } catch {
        reject(new Error("JSON invalide."));
      }
    });
    req.on("error", reject);
  });
}

export function isLocalHost(host: string | undefined, port: number, lan: string[] = []): boolean {
  return ["127.0.0.1", "localhost", ...lan].some((name) => host === `${name}:${port}`);
}

/** Cartes réseau de machines virtuelles et de conteneurs, reconnues à leur nom ou à leur adresse matérielle. */
const VIRTUAL_NAME = /virtualbox|vboxnet|vmware|vmnet|vethernet|hyper-v|docker|^br-|^veth|virbr|wsl/i;
const VIRTUALBOX_HOST_ONLY_MAC = /^0a:00:27/i;

/**
 * Adresses IPv4 privées de la machine (10/8, 172.16/12, 192.168/16), les plus
 * probablement joignables d'abord : les cartes virtuelles passent en dernier (elles
 * restent acceptées), puis 192.168.x est préféré.
 */
export function lanAddresses(interfaces = networkInterfaces()): string[] {
  return Object.entries(interfaces)
    .flatMap(([name, list]) =>
      (list ?? [])
        .filter((a) => a.family === "IPv4" && !a.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address))
        .map((a) => ({
          address: a.address,
          rank: (VIRTUAL_NAME.test(name) || VIRTUALBOX_HOST_ONLY_MAC.test(a.mac) ? 2 : 0) + (a.address.startsWith("192.168.") ? 0 : 1),
        })),
    )
    .sort((a, b) => a.rank - b.rank)
    .map((a) => a.address);
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

function send(res: ServerResponse, status: number, text: string): void {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(text);
}
