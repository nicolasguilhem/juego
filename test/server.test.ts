import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { makeTempDir } from "./helpers/tmp.ts";
import { Factory } from "../src/factory.ts";
import { NodeCommandRunner } from "../src/process/runner.ts";
import { isLocalHost, startServer } from "../src/server/server.ts";
import { TEST_CONFIG } from "./helpers/fakeLlm.ts";

test("en-tête Host : les adresses du réseau local ne sont acceptées que si on les fournit", () => {
  assert.equal(isLocalHost("192.168.1.27:4317", 4317), false);
  assert.equal(isLocalHost("192.168.1.27:4317", 4317, ["192.168.1.27"]), true);
  assert.equal(isLocalHost("evil.example:4317", 4317, ["192.168.1.27"]), false);
});

test("en-tête Host : seuls 127.0.0.1 et localhost sur le bon port sont acceptés", () => {
  assert.equal(isLocalHost("127.0.0.1:4317", 4317), true);
  assert.equal(isLocalHost("localhost:4317", 4317), true);
  assert.equal(isLocalHost("evil.example:4317", 4317), false);
  assert.equal(isLocalHost("127.0.0.1:80", 4317), false);
});

test("API : jeton exigé, création de projet, nom refusé par le lexique", async () => {
  const config = { ...TEST_CONFIG, projectsDir: makeTempDir("serveur-") };
  const factory = new Factory(config, new NodeCommandRunner(), { env: { TEST_KEY: "k" } });
  const port = 43000 + Math.floor(Math.random() * 1000);
  const server = await startServer(factory, port);
  const base = `http://127.0.0.1:${port}`;
  const page = await (await fetch(base)).text();
  const token = /const TOKEN = "([0-9a-f]+)"/.exec(page)?.[1];
  assert.ok(token);

  const forged = await fetch(`${base}/api/projets`, { method: "POST", body: JSON.stringify({ name: "x" }) });
  assert.equal(forged.status, 403);

  const post = (path: string, body: unknown) =>
    fetch(`${base}${path}`, { method: "POST", headers: { "X-Juego-Token": token!, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const created = await post("/api/projets", { name: "Le Code Secret" });
  assert.equal(created.status, 201);
  const { slug } = (await created.json()) as { slug: string };
  assert.equal(slug, "le-code-secret");
  assert.equal((await post("/api/projets", { name: "casino royal" })).status, 400);

  const list = (await (await fetch(`${base}/api/projets`)).json()) as { projects: Array<{ slug: string; phase: string }> };
  assert.deepEqual(list.projects.map((p) => [p.slug, p.phase]), [["le-code-secret", "specInterview"]]);
  const wrongPhase = await post(`/api/projets/${slug}/style/message`, { text: "bleu" });
  assert.equal(wrongPhase.status, 400);
  await server.close();
});
