import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { STATIONS, stationOf } from "../domain/factoryState.ts";
import type { Factory } from "../factory.ts";
import { lexiconCheck } from "../guardrails/guardian.ts";
import type { ProgressEvent } from "../progress/events.ts";

const PAGE_PATH = join(dirname(fileURLToPath(import.meta.url)), "page.html");
const MAX_BODY = 64 * 1024;

/**
 * Interface locale de l'usine. N'écoute que sur 127.0.0.1, refuse les en-têtes
 * Host inattendus (protection contre le DNS rebinding) et exige un jeton
 * propre à chaque lancement pour toute action (protection contre les requêtes
 * forgées depuis une autre page du navigateur).
 */
export function startServer(factory: Factory, port: number): Promise<{ close: () => Promise<void> }> {
  const token = randomBytes(24).toString("hex");
  const clients = new Set<ServerResponse>();
  const history: ProgressEvent[] = [];
  const running = new Set<string>();

  factory.bus.onProgress((event) => {
    history.push(event);
    if (history.length > 500) history.shift();
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const client of clients) client.write(payload);
  });

  /** Lance une tâche longue en arrière-plan, une seule à la fois par projet. */
  const background = (slug: string, task: () => Promise<unknown>) => {
    running.add(slug);
    task()
      .catch((error: Error) =>
        factory.bus.emitProgress({ type: "needsAdult", kidMessage: "Quelque chose s'est mal passé. Appelle un adulte !", report: error.message }),
      )
      .finally(() => running.delete(slug));
  };

  const server = createServer(async (req, res) => {
    try {
      if (!isLocalHost(req.headers.host, port)) return send(res, 403, "Accès refusé");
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
        for (const event of history) res.write(`data: ${JSON.stringify(event)}\n\n`);
        clients.add(res);
        req.on("close", () => clients.delete(res));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/projets") {
        const projects = factory.store.list().map((slug) => {
          const meta = factory.store.open(slug).readMeta();
          return { slug, name: meta.name, phase: meta.state.phase, station: stationOf(meta.state.phase), iteration: meta.state.iteration, running: running.has(slug) };
        });
        return json(res, 200, { stations: STATIONS, projects });
      }
      if (parts[0] === "api" && parts[1] === "projets" && parts[2] && req.method === "GET") {
        const slug = parts[2];
        if (parts[3] === "maquettes") {
          const path = factory.mockupPath(slug);
          if (!existsSync(path)) return send(res, 404, "Pas encore de maquettes");
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:",
            "Cache-Control": "no-store",
          });
          return res.end(readFileSync(path));
        }
        return json(res, 200, { ...factory.readSnapshot(slug), running: running.has(slug) });
      }

      if (req.method !== "POST") return send(res, 404, "Introuvable");
      if (req.headers["x-usine-token"] !== token) return send(res, 403, "Jeton invalide");
      const body = await readJson(req);

      if (url.pathname === "/api/projets") {
        const name = String(body.name ?? "").trim().slice(0, 40);
        if (!name) return json(res, 400, { error: "Donne un nom à ton jeu." });
        const verdict = lexiconCheck(name);
        if (verdict && verdict.decision !== "accept") return json(res, 400, { error: verdict.kidMessage ?? "Choisis un autre nom." });
        const project = await factory.createProject(name);
        return json(res, 201, { slug: project.readMeta().slug });
      }

      if (parts[0] !== "api" || parts[1] !== "projets" || !parts[2]) return send(res, 404, "Introuvable");
      const slug = parts[2];
      const action = parts.slice(3).join("/");
      if (running.has(slug)) return json(res, 409, { error: "L'usine travaille déjà sur ce jeu." });
      const adultPresent = body.adultPresent === true;

      switch (action) {
        case "idee/message":
          return json(res, 200, await factory.specMessage(slug, String(body.text ?? "")));
        case "idee/terminer":
          return json(res, 200, await factory.specDraft(slug));
        case "idee/porte":
          await factory.specGate(slug, { approved: body.approved === true, reason: str(body.reason), detail: str(body.detail), adultPresent });
          return json(res, 200, { ok: true });
        case "style/message":
          return json(res, 200, await factory.designMessage(slug, String(body.text ?? "")));
        case "style/terminer":
          return json(res, 200, await factory.designDraft(slug));
        case "style/porte":
          await factory.designGate(slug, { approved: body.approved === true, reason: str(body.reason), detail: str(body.detail), adultPresent });
          return json(res, 200, { ok: true });
        case "fabriquer":
          background(slug, async () => {
            const meta = factory.store.open(slug).readMeta();
            const changesPath = join(factory.store.open(slug).root, "retours", `changements-iteration-${meta.state.iteration}.json`);
            const changes = existsSync(changesPath) ? (JSON.parse(readFileSync(changesPath, "utf8")) as string[]) : [];
            await factory.fabricate(slug, changes);
          });
          return json(res, 202, { started: true });
        case "jouer":
          background(slug, () => factory.play(slug));
          return json(res, 202, { started: true });
        case "retours/sondage":
          return json(res, 200, await factory.feedbackSubmit(slug, body.survey));
        case "retours/choix":
          return json(res, 200, await factory.feedbackChoose(slug, Array.isArray(body.ids) ? body.ids.map(String) : [], adultPresent));
        case "terminer":
          factory.finish(slug);
          return json(res, 200, { ok: true });
        default:
          return send(res, 404, "Introuvable");
      }
    } catch (error) {
      json(res, 400, { error: (error as Error).message });
    }
  });

  return new Promise((resolve) =>
    server.listen(port, "127.0.0.1", () =>
      resolve({
        close: () =>
          new Promise<void>((done) => {
            for (const client of clients) client.end();
            server.close(() => done());
            server.closeAllConnections();
          }),
      }),
    ),
  );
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

export function isLocalHost(host: string | undefined, port: number): boolean {
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

function send(res: ServerResponse, status: number, text: string): void {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(text);
}
