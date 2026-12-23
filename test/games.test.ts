import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { checkImports } from "../src/checks/staticChecks.ts";
import { createGamesServer } from "../src/server/games.ts";
import { makeTempDir } from "./helpers/tmp.ts";

test("jeux web : fichiers du jeu seulement, en-tête Host contrôlé", async () => {
  const dir = makeTempDir("jeux-");
  const web = join(dir, "web");
  mkdirSync(web);
  writeFileSync(join(web, "index.html"), "<p>jeu</p>");
  writeFileSync(join(dir, "secret.txt"), "secret");
  let port = 0;
  const server = createGamesServer(
    (slug) => (slug === "mon-jeu" ? web : undefined),
    (host) => host === `127.0.0.1:${port}`,
  );
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  port = (server.address() as AddressInfo).port;
  // `fetch` normaliserait les `..` : la requête brute les transmet tels quels.
  const get = (path: string, host = `127.0.0.1:${port}`) =>
    new Promise<number>((done) => request({ port, host: "127.0.0.1", path, headers: { host } }, (res) => (res.resume(), done(res.statusCode!))).end());

  assert.equal(await get("/mon-jeu/"), 200);
  assert.equal(await get("/mon-jeu"), 301);
  assert.equal(await get("/autre/"), 404);
  assert.equal(await get("/mon-jeu/../secret.txt"), 404);
  assert.equal(await get("/mon-jeu/%2e%2e%2fsecret.txt"), 404);
  assert.equal(await get("/mon-jeu/", "evil.example"), 403);
  server.close();
});

test("contrôles statiques : aucun accès au navigateur depuis le code d'un jeu", () => {
  for (const target of ["dart:js_interop", "dart:html", "package:web/web.dart"])
    assert.equal(checkImports("lib/ui/a.dart", `import '${target}';`, "jeu")[0]?.code, "forbiddenImport", target);
});
