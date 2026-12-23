import { existsSync, readFileSync, statSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { extname, join, resolve, sep } from "node:path";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
};

/** Le jeu ne peut charger et contacter que ce serveur : rien ne part vers Internet. */
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "worker-src 'self' blob:",
].join("; ");

/**
 * Sert les versions web des jeux sur un port distinct de l'interface : le code
 * d'un jeu n'a ainsi pas la même origine que l'espace parent. Lecture seule.
 */
export function createGamesServer(webDir: (slug: string) => string | undefined, acceptsHost: (host: string | undefined) => boolean): Server {
  return createServer((req, res) => {
    const reply = (status: number, text: string) => {
      res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(text);
    };
    try {
      if (!acceptsHost(req.headers.host)) return reply(403, "Accès refusé");
      if (req.method !== "GET" && req.method !== "HEAD") return reply(404, "Introuvable");
      const path = decodeURIComponent((req.url ?? "/").split("?")[0]!);
      const match = /^\/([a-z0-9-]+)(\/.*)?$/.exec(path);
      const root = match && webDir(match[1]!);
      if (!match || !root) return reply(404, "Introuvable");
      if (!match[2]) {
        res.writeHead(301, { Location: `/${match[1]}/` });
        return res.end();
      }
      const file = resolve(join(root, match[2].endsWith("/") ? `${match[2]}index.html` : match[2]));
      if (!file.startsWith(resolve(root) + sep) || !existsSync(file) || !statSync(file).isFile()) return reply(404, "Introuvable");
      // Lu avant l'en-tête : une erreur de lecture doit encore pouvoir donner une réponse d'erreur.
      const body = req.method === "HEAD" ? undefined : readFileSync(file);
      res.writeHead(200, {
        "Content-Type": TYPES[extname(file)] ?? "application/octet-stream",
        "Content-Security-Policy": CSP,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-cache",
      });
      res.end(body);
    } catch {
      reply(400, "Requête invalide");
    }
  });
}
