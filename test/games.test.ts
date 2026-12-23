import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { checkCharacters, checkImports } from "../src/checks/staticChecks.ts";
import { createGamesServer } from "../src/server/games.ts";
import { lanAddresses } from "../src/server/server.ts";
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
  // Fichier présent mais illisible (EIO) : réponse d'erreur, le processus survit.
  if (process.platform === "linux") {
    symlinkSync("/proc/self/mem", join(web, "illisible.js"));
    assert.equal(await get("/mon-jeu/illisible.js"), 400);
    assert.equal(await get("/mon-jeu/"), 200);
  }
  server.close();
});

test("contrôles statiques : aucun accès au navigateur depuis le code d'un jeu", () => {
  for (const target of ["dart:js_interop", "dart:html", "package:web/web.dart"])
    assert.equal(checkImports("lib/ui/a.dart", `import '${target}';`, "jeu")[0]?.code, "forbiddenImport", target);
});

test("contrôles statiques : ni emoji ni symbole que la version web ne saurait afficher", () => {
  for (const text of ["Bravo 🎉", "★", "Suite →", String.raw`Text('\u{1F600}')`])
    assert.equal(checkCharacters("lib/ui/a.dart", text)[0]?.code, "unsupportedCharacter", text);
  assert.deepEqual(checkCharacters("lib/ui/a.dart", "Élève : « 3 × 2 € » • n° 1… œuf"), []);
});

test("adresses du réseau local : les cartes virtuelles passent après les vraies", () => {
  const card = (address: string, mac = "aa:bb:cc:dd:ee:ff") => [{ address, mac, family: "IPv4" as const, internal: false, netmask: "255.255.255.0", cidr: null }];
  const found = lanAddresses({ "Ethernet 2": card("192.168.56.1", "0a:00:27:00:00:01"), docker0: card("172.17.0.1"), "Wi-Fi": card("10.0.0.5") });
  assert.deepEqual(found, ["10.0.0.5", "192.168.56.1", "172.17.0.1"]);
});
