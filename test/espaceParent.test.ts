import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { makeTempDir } from "./helpers/tmp.ts";
import type { FactoryConfig } from "../src/config.ts";
import { Factory } from "../src/factory.ts";
import type { CommandRunner } from "../src/process/runner.ts";
import { NodeCommandRunner } from "../src/process/runner.ts";
import { openBrowser } from "../src/server/openBrowser.ts";
import { ParentAuth } from "../src/server/parentAuth.ts";
import { startServer } from "../src/server/server.ts";
import { TEST_CONFIG } from "./helpers/fakeLlm.ts";

const tmp = makeTempDir;

test("code parent : seul un hachage est écrit, erreurs limitées, verrouillage par inactivité", async () => {
  let now = 1_000;
  const path = join(tmp("parent-"), "parent.json");
  const auth = new ParentAuth(path, { now: () => now, idleMs: 60_000, maxFailures: 2, lockMs: 10_000 });
  assert.equal(auth.isSet(), false);
  const first = await auth.setInitial("tournesol", auth.setupToken);
  assert.equal(auth.isValid(first), true);
  assert.ok(!readFileSync(path, "utf8").includes("tournesol"), "le code ne doit jamais être écrit en clair");
  await assert.rejects(auth.setInitial("autre", auth.setupToken), /existe déjà/);

  await assert.rejects(auth.login("faux"), /incorrect/);
  await assert.rejects(auth.login("faux"), /incorrect/);
  await assert.rejects(auth.login("tournesol"), /Trop d'essais/, "le bon code est refusé pendant le blocage");
  now += 10_001;
  const session = await auth.login("tournesol");
  assert.equal(auth.isValid(session), true);
  now += 59_000;
  assert.equal(auth.isValid(session), true, "l'activité prolonge la session");
  now += 61_000;
  assert.equal(auth.isValid(session), false, "l'inactivité verrouille");

  const again = await auth.login("tournesol");
  await auth.change("tournesol", "nouveau-code");
  assert.equal(auth.isValid(again), false, "changer le code ferme les sessions");
  await assert.rejects(auth.login("tournesol"), /incorrect/);
  await auth.login("nouveau-code");
  await assert.rejects((() => { const a = new ParentAuth(join(tmp("parent-"), "p.json")); return a.setInitial("abc", a.setupToken); })(), /entre 4 et 64/);
});

test("espace parent : première configuration, verrou, validations, reprise et suppression", async () => {
  const dir = tmp("espace-");
  const configPath = join(dir, "config.json");
  const auth = new ParentAuth(join(dir, "parent.json"));
  const projectsDir = join(dir, "projets");
  const env = { TEST_KEY: "k" };
  const createFactory = (config: FactoryConfig) => new Factory(config, new NodeCommandRunner(), { env });
  const port = 44000 + Math.floor(Math.random() * 1000);
  const server = await startServer(null, port, { auth, configPath, createFactory });
  const base = `http://127.0.0.1:${port}`;
  const token = /const TOKEN = "([0-9a-f]+)"/.exec(await (await fetch(base)).text())?.[1];
  assert.ok(token);
  const post = (path: string, body: unknown, session?: string) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { "X-Juego-Token": token, "Content-Type": "application/json", ...(session ? { "X-Juego-Parent": session } : {}) },
      body: JSON.stringify(body),
    });
  const get = (path: string, session?: string) => fetch(`${base}${path}`, { headers: session ? { "X-Juego-Parent": session } : {} });

  // Premier lancement : ni code ni configuration.
  assert.deepEqual(await (await get("/api/etat")).json(), { configured: false, parentCodeSet: false, parentUnlocked: false });
  assert.equal((await post("/api/projets", { name: "Mon jeu" })).status, 503);
  assert.equal(((await (await get("/api/projets")).json()) as { configured: boolean }).configured, false);
  assert.equal((await fetch(`${base}/api/parent/config`, { method: "POST", body: "{}" })).status, 403, "jeton de page exigé");
  assert.equal((await post("/api/parent/config", {})).status, 401, "session parent exigée");
  assert.equal((await post("/api/parent/code", { code: "tournesol" })).status, 401, "code d'installation exigé");
  assert.equal((await post("/api/parent/code", { code: "tournesol", setup: "faux" })).status, 401);
  assert.equal((await post("/api/parent/code", { code: "ab", setup: auth.setupToken })).status, 400);

  const created = await post("/api/parent/code", { code: "tournesol", setup: auth.setupToken });
  assert.equal(created.status, 201);
  const { session } = (await created.json()) as { session: string };
  assert.equal((await post("/api/parent/code", { code: "autre", setup: auth.setupToken })).status, 403, "le code ne se redéfinit pas sans l'ancien");
  assert.equal((await post("/api/parent/connexion", { code: "mauvais" })).status, 401);
  assert.deepEqual(await (await get("/api/etat", session)).json(), { configured: false, parentCodeSet: true, parentUnlocked: true });

  // Configuration : invalide refusée, valide enregistrée et juego créé à chaud.
  const read = (await (await post("/api/parent/config", {}, session)).json()) as { exists: boolean; config: unknown; roles: Record<string, string> };
  assert.equal(read.exists, false);
  assert.equal(read.config, null);
  assert.equal(read.roles.developer, "frontier");
  assert.equal((await post("/api/parent/config/enregistrer", { config: { version: 1 } }, session)).status, 400);
  assert.equal(existsSync(configPath), false);
  const config = {
    version: 1,
    projectsDir,
    llm: {
      providers: [{ id: "test", baseUrl: "https://llm.example.test/v1", apiKeyEnv: "TEST_KEY" }],
      tiers: { light: { provider: "test", model: "a" }, standard: { provider: "test", model: "b" }, frontier: { provider: "test", model: "c" } },
    },
    sandbox: {},
  };
  const saved = await post("/api/parent/config/enregistrer", { config }, session);
  assert.equal(saved.status, 200);
  assert.ok(existsSync(configPath));
  assert.ok(!readFileSync(configPath, "utf8").includes('"apiKey"'), "aucune clé dans le fichier");
  assert.equal(((await (await get("/api/etat")).json()) as { configured: boolean }).configured, true);

  // Diagnostic accessible au parent seulement.
  assert.equal((await post("/api/parent/diagnostic", {})).status, 401);
  const diagnostic = (await (await post("/api/parent/diagnostic", {}, session)).json()) as { checks: Array<{ id: string; ok: boolean }> };
  assert.ok(diagnostic.checks.some((c) => c.id === "node"));

  // « Un adulte est là » ne compte que pour une session parent ouverte.
  const made = await post("/api/projets", { name: "Le Jeu Test" });
  assert.equal(made.status, 201);
  const { slug } = (await made.json()) as { slug: string };
  const avancement = (await (await get(`/api/projets/${slug}/avancement`)).json()) as { phase: string; builds: unknown[]; report?: string };
  assert.equal(avancement.phase, "specInterview");
  assert.deepEqual(avancement.builds, []);
  const liste = (await (await get("/api/projets")).json()) as { projects: { slug: string; lastBuild: unknown }[] };
  assert.equal(liste.projects.find((p) => p.slug === slug)?.lastBuild, null);

  // Projet bloqué : le rapport technique n'est visible que du parent.
  const blocked = new Factory(
    { ...TEST_CONFIG, projectsDir },
    new NodeCommandRunner(),
    { env },
  );
  blocked.applyEvent(blocked.store.open(slug), { type: "specReady" });
  blocked.applyEvent(blocked.store.open(slug), { type: "specApproved" });
  blocked.applyEvent(blocked.store.open(slug), { type: "designReady" });
  blocked.applyEvent(blocked.store.open(slug), { type: "designApproved" });
  blocked.applyEvent(blocked.store.open(slug), { type: "buildFailed", report: "RAPPORT SECRET" });
  const asKid = (await (await get(`/api/projets/${slug}/avancement`)).json()) as { needsAdult: boolean; report?: string };
  assert.equal(asKid.needsAdult, true);
  assert.equal(asKid.report, undefined);
  const asParent = (await (await get(`/api/projets/${slug}/avancement`, session)).json()) as { report?: string };
  assert.equal(asParent.report, "RAPPORT SECRET");

  // Fil de fabrication relu dans le journal : conservé, avec le détail technique réservé au parent.
  blocked.store.open(slug).journal({ kind: "progress", event: { type: "agentActivity", stepId: "s", kidMessage: "J'écris du code", technical: "write lib/x.dart" } });
  const feedKid = (await (await get(`/api/projets/${slug}/avancement`)).json()) as { feed: Array<{ event: Record<string, unknown> }> };
  assert.equal(feedKid.feed.at(-1)?.event.kidMessage, "J'écris du code");
  assert.equal(feedKid.feed.at(-1)?.event.technical, undefined);
  const feedParent = (await (await get(`/api/projets/${slug}/avancement`, session)).json()) as { feed: Array<{ event: Record<string, unknown> }> };
  assert.equal(feedParent.feed.at(-1)?.event.technical, "write lib/x.dart");

  // Étape en cours, pour la barre de progression : relue même quand le fil est tronqué.
  const project = blocked.store.open(slug);
  project.journal({ kind: "progress", event: { type: "stepStarted", stepId: "7", kidLabel: "Je fabrique le menu", index: 7, total: 8 } });
  for (let i = 0; i < 510; i++) project.journal({ kind: "progress", event: { type: "info", kidMessage: "…" } });
  const step = async () => ((await (await get(`/api/projets/${slug}/avancement`)).json()) as { step?: unknown }).step;
  assert.deepEqual(await step(), { index: 7, total: 8, kidLabel: "Je fabrique le menu", done: false });
  project.journal({ kind: "progress", event: { type: "stepCompleted", stepId: "7" } });
  assert.deepEqual(await step(), { index: 7, total: 8, kidLabel: "Je fabrique le menu", done: true });
  project.journal({ kind: "fabricationStarted" });
  assert.equal(await step(), undefined);

  // Brouillon refusé : réservé au parent, vide tant qu'aucun brouillon n'est gardé.
  assert.equal((await post(`/api/parent/projets/${slug}/brouillon`, {})).status, 401);
  assert.equal((await post(`/api/parent/projets/${slug}/brouillon/corriger`, {})).status, 401);
  assert.deepEqual(await (await post(`/api/parent/projets/${slug}/brouillon`, {}, session)).json(), { markdown: null, issues: [] });
  assert.notEqual((await post(`/api/parent/projets/${slug}/brouillon/corriger`, {}, session)).status, 200, "rien à corriger sans brouillon");

  assert.equal((await post(`/api/parent/projets/${slug}/reprendre`, {})).status, 401);
  assert.equal((await post(`/api/parent/projets/${slug}/reprendre`, {}, session)).status, 200);
  assert.equal(blocked.store.open(slug).readMeta().state.phase, "implementing");

  assert.equal((await post(`/api/parent/projets/${slug}/supprimer`, {})).status, 401);
  assert.equal((await post(`/api/parent/projets/${slug}/supprimer`, {}, session)).status, 200);
  assert.deepEqual(blocked.store.list(), []);
  assert.equal((await post("/api/parent/projets/../../etc/supprimer", {}, session)).status, 404);

  // Verrouillage explicite.
  await post("/api/parent/deconnexion", {}, session);
  assert.equal((await post("/api/parent/config", {}, session)).status, 401);
  await server.close();
});

test("validation d'une porte : adultPresent exige une session parent", async () => {
  const dir = tmp("porte-");
  const auth = new ParentAuth(join(dir, "parent.json"));
  const factory = new Factory({ ...TEST_CONFIG, projectsDir: join(dir, "projets") }, new NodeCommandRunner(), { env: { TEST_KEY: "k" } });
  const port = 45000 + Math.floor(Math.random() * 1000);
  const server = await startServer(factory, port, { auth, configPath: join(dir, "config.json") });
  const base = `http://127.0.0.1:${port}`;
  const token = /const TOKEN = "([0-9a-f]+)"/.exec(await (await fetch(base)).text())?.[1] ?? "";
  const post = (path: string, body: unknown, session?: string) =>
    fetch(`${base}${path}`, { method: "POST", headers: { "X-Juego-Token": token, ...(session ? { "X-Juego-Parent": session } : {}) }, body: JSON.stringify(body) });
  const { slug } = (await (await post("/api/projets", { name: "Porte" })).json()) as { slug: string };
  const { session } = (await (await post("/api/parent/code", { code: "tournesol", setup: auth.setupToken })).json()) as { session: string };

  const project = factory.store.open(slug);
  factory.applyEvent(project, { type: "specReady" });
  const approve = (s?: string) => post(`/api/projets/${slug}/idee/porte`, { approved: true, adultPresent: true }, s);
  assert.equal((await approve()).status, 200);
  const gates = () => project.readJournal().filter((e) => e.kind === "gate").map((e) => e.adultPresent);
  assert.deepEqual(gates(), [false], "sans session parent, l'adulte n'est pas réputé présent");
  // Avec une session parent ouverte, le drapeau est conservé.
  const second = (await (await post("/api/projets", { name: "Porte deux" })).json()) as { slug: string };
  const other = factory.store.open(second.slug);
  factory.applyEvent(other, { type: "specReady" });
  const ok = await post(`/api/projets/${second.slug}/idee/porte`, { approved: true, adultPresent: true }, session);
  assert.equal(ok.status, 200);
  assert.deepEqual(other.readJournal().filter((e) => e.kind === "gate").map((e) => e.adultPresent), [true]);
  await server.close();
});

test("ouverture du navigateur : commande selon le système, échec non bloquant", async () => {
  const calls: string[][] = [];
  const runner: CommandRunner = {
    run: async (command, args) => {
      calls.push([command, ...args]);
      return { exitCode: 0, stdout: "", stderr: "", stdoutBuffer: Buffer.alloc(0), timedOut: false };
    },
  };
  assert.equal(await openBrowser(runner, "http://127.0.0.1:4317", "linux"), true);
  await openBrowser(runner, "http://127.0.0.1:4317", "darwin");
  await openBrowser(runner, "http://127.0.0.1:4317", "win32");
  assert.deepEqual(calls, [
    ["xdg-open", "http://127.0.0.1:4317"],
    ["open", "http://127.0.0.1:4317"],
    ["cmd", "/c", "start", "", "http://127.0.0.1:4317"],
  ]);
  const failing: CommandRunner = { run: async () => Promise.reject(new Error("absent")) };
  assert.equal(await openBrowser(failing, "http://127.0.0.1:4317", "linux"), false);
});

test("des essais simultanés ne dépassent pas la limite d'erreurs", async () => {
  const auth = new ParentAuth(join(tmp("parent-"), "p.json"), { maxFailures: 3, lockMs: 60_000 });
  await auth.setInitial("tournesol", auth.setupToken);
  const results = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => auth.login(`faux-${i}`)));
  const locked = results.filter((r) => r.status === "rejected" && (r.reason as { status?: number }).status === 429);
  assert.equal(locked.length, 17, "après 3 erreurs, tous les essais suivants sont bloqués");
});

test("deux créations simultanées du code parent : une seule réussit", async () => {
  const auth = new ParentAuth(join(tmp("parent-"), "p.json"));
  const results = await Promise.allSettled([auth.setInitial("premier", auth.setupToken), auth.setInitial("second", auth.setupToken)]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
});

test("fin d'entretien : fiche incomplète → cases manquantes, et 409 si un tour est en cours", async () => {
  const dir = tmp("fin-");
  const auth = new ParentAuth(join(dir, "parent.json"));
  const factory = new Factory({ ...TEST_CONFIG, projectsDir: join(dir, "projets") }, new NodeCommandRunner(), { env: { TEST_KEY: "k" } });
  const port = 45000 + Math.floor(Math.random() * 1000);
  const server = await startServer(factory, port, { auth, configPath: join(dir, "config.json") });
  const base = `http://127.0.0.1:${port}`;
  const token = /const TOKEN = "([0-9a-f]+)"/.exec(await (await fetch(base)).text())?.[1] ?? "";
  const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers: { "X-Juego-Token": token }, body: JSON.stringify(body) });
  const { slug } = (await (await post("/api/projets", { name: "Fin" })).json()) as { slug: string };

  const incomplete = (await (await post(`/api/projets/${slug}/idee/terminer`, {})).json()) as { ok: boolean; issues: string[]; missing: string[] };
  assert.equal(incomplete.ok, false);
  assert.ok(incomplete.missing.length > 0);
  assert.match(incomplete.issues[0]!, /Il reste encore à finir : .+\./);

  const snap = factory.readSnapshot(slug);
  assert.equal(snap.specComplete, false);
  assert.equal(snap.designComplete, false);
  assert.equal(snap.finishLabels.spec, "Vérifier et sauvegarder la fiche du jeu");
  assert.equal(snap.finishLabels.design, "Vérifier et sauvegarder le style");

  // Un tour en cours (verrou pris) : message et fin répondent 409.
  const internals = factory as unknown as { interviewing: Set<string> };
  internals.interviewing.add(slug);
  assert.equal((await post(`/api/projets/${slug}/idee/message`, { text: "salut" })).status, 409);
  assert.equal((await post(`/api/projets/${slug}/idee/terminer`, {})).status, 409);
  internals.interviewing.delete(slug);
  await server.close();
});
