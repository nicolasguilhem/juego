import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { makeTempDir } from "./helpers/tmp.ts";
import { Guardian } from "../src/guardrails/guardian.ts";
import { NodeCommandRunner } from "../src/process/runner.ts";
import { ProjectStore } from "../src/storage/projectStore.ts";
import { checkContrast } from "../src/template/designTokens.ts";
import { DESIGN_FINISH_LABEL, SPEC_FINISH_LABEL, isAffirmative, isComplete, remainingText, withoutFinishLabels } from "../src/workshops/common.ts";
import { DESIGN_SLOTS, DesignWorkshop, INTERFACE_COLORS, displayDesignValue, renderMockups, tokensFromChoices } from "../src/workshops/designWorkshop.ts";
import { FeedbackWorkshop } from "../src/workshops/feedbackWorkshop.ts";
import { lintSpecification } from "../src/workshops/specLinter.ts";
import { SPEC_SLOTS, SpecWorkshop } from "../src/workshops/specWorkshop.ts";
import { fakeLlm } from "./helpers/fakeLlm.ts";

const ARCH = new URL("../docs/exemples/architecture-technique.md", import.meta.url).pathname;
const SPEC = new URL("../docs/exemples/specification-mastermind.md", import.meta.url).pathname;
const MASTERMIND = readFileSync(SPEC, "utf8");

async function newProject(withSpec = false) {
  const store = new ProjectStore(makeTempDir("ateliers-"), new NodeCommandRunner());
  return store.create({ name: "Mon jeu", architecturePath: ARCH, specificationPath: withSpec ? SPEC : undefined, hostPlatform: "linux" });
}

test("linter : la spec Mastermind n'échoue que sur ses décisions ouvertes", () => {
  assert.deepEqual(lintSpecification(MASTERMIND).map((i) => i.code), ["openDecisions"]);
  const resolved = MASTERMIND.replace(/## 10\. Décisions ouvertes[\s\S]*$/, "## 10. Décisions ouvertes\n\n- Aucune\n");
  assert.deepEqual(lintSpecification(resolved), []);
});

test("linter : sections, quit, sons, couleurs hors palette", () => {
  const codes = lintSpecification("## 1. Règles du jeu\nOn entend des sons. Couleur #123456.\n").map((i) => i.code);
  assert.ok(codes.includes("missingSection:stateMachine"));
  assert.ok(codes.includes("forbiddenTerm"));
  assert.ok(codes.includes("colorOutsidePalette"));
  const noQuit = MASTERMIND.replace(/\| tout état \| quit \| retour au menu \|/, "").replace(/quit/g, "sortir");
  assert.ok(lintSpecification(noQuit).some((i) => i.code === "quitTransition"));
});

test("entretien : message bloqué par le Gardien sans appel LLM, puis tour normal qui met à jour la fiche", async () => {
  const project = await newProject();
  const calls: Array<{ model: string; messages: unknown[] }> = [];
  const llm = fakeLlm([
    { decision: "accept" },
    { reply: "Super ! Tu veux jouer seul ou à deux ?", quickReplies: ["Seul", "À deux"], slotUpdates: [{ slot: "idea", value: "un jeu de code secret avec des couleurs", status: "proposed" }, { slot: "inconnu", value: "x", status: "confirmed" }], ideaForLater: "des sons quand on gagne" },
    { decision: "accept" },
  ], calls);
  const workshop = new SpecWorkshop({ project, llm, guardian: new Guardian({ llm }), exampleSpecPath: SPEC });

  const blocked = await workshop.message("un jeu où on doit tuer tout le monde");
  assert.equal(blocked.guardian?.decision, "refuse");
  assert.equal(calls.length, 0, "aucun LLM n'a vu le message refusé");

  const turn = await workshop.message("je veux deviner un code de couleurs avec des sons");
  assert.equal(turn.reply, "Super ! Tu veux jouer seul ou à deux ?");
  assert.equal(turn.sheet.slots.idea?.status, "confirmed", "l'idée de départ est confirmée tout de suite");
  assert.equal(turn.sheet.slots.inconnu, undefined, "case inconnue ignorée");
  assert.equal(turn.complete, false);
  assert.match(readFileSync(project.ideasForLaterPath, "utf8"), /des sons quand on gagne/);
  const history = workshop.files.readHistory(0);
  assert.equal(history.filter((h) => h.blocked).length, 1);
});

test("rédaction : le linter refuse une version, la suivante passe oracle, conformité et Gardien", async () => {
  const project = await newProject();
  const good = MASTERMIND.replace(/## 10\. Décisions ouvertes[\s\S]*$/, "## 10. Décisions ouvertes\n\n- Aucune\n");
  const llm = fakeLlm([
    { markdown: MASTERMIND },
    { markdown: good },
    { examples: [{ id: "1", expectedInSpec: "4/0", recomputed: "4/0", matches: true }] },
    { compliant: true, issues: [] },
    { decision: "accept" },
  ]);
  const workshop = new SpecWorkshop({ project, llm, guardian: new Guardian({ llm }), exampleSpecPath: SPEC });
  const sheet = workshop.files.readSheet(SPEC_SLOTS);
  for (const s of SPEC_SLOTS) sheet.slots[s.id] = { value: "ok", status: "confirmed" };
  workshop.files.writeSheet(sheet);
  assert.equal(isComplete(sheet, SPEC_SLOTS), true);
  const result = await workshop.draft();
  assert.equal(result.ok, true);
  assert.equal(readFileSync(project.specificationPath, "utf8"), good);
  assert.ok(project.readJournal().some((e) => e.kind === "specLintRepaired"));
  assert.ok(!project.readJournal().some((e) => e.kind === "specRejected"), "un refus linter gratuit n'est pas montré comme refus");
});

test("rédaction : un exemple mal calculé est renvoyé au Rédacteur", async () => {
  const project = await newProject();
  const good = MASTERMIND.replace(/## 10\. Décisions ouvertes[\s\S]*$/, "## 10. Décisions ouvertes\n\n- Aucune\n");
  const llm = fakeLlm([{ markdown: good }, { examples: [{ id: "8", expectedInSpec: "2/1", recomputed: "1/2", matches: false }] }]);
  const workshop = new SpecWorkshop({ project, llm, guardian: new Guardian({ llm }), exampleSpecPath: SPEC });
  const result = await workshop.draft(1);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.issues[0]!, /exemple 8/);
});

test("rédaction : une retouche reçoit la version précédente, les refus du linter ne consomment pas le budget", async () => {
  const project = await newProject();
  const good = MASTERMIND.replace(/## 10\. Décisions ouvertes[\s\S]*$/, "## 10. Décisions ouvertes\n\n- Aucune\n");
  const lintBad = `${good}\n## 11. Notes\n\nOn peut jouer en ligne avec un ami.\n`;
  const calls: Array<{ model: string; messages: unknown[] }> = [];
  const llm = fakeLlm([
    { markdown: lintBad },
    { markdown: lintBad },
    { markdown: good },
    { examples: [{ id: "1", expectedInSpec: "a", recomputed: "b", matches: false }] },
  ], calls);
  const workshop = new SpecWorkshop({ project, llm, guardian: new Guardian({ llm }), exampleSpecPath: SPEC });
  const sheet = workshop.files.readSheet(SPEC_SLOTS);
  for (const s of SPEC_SLOTS) sheet.slots[s.id] = { value: "ok", status: "confirmed" };
  workshop.files.writeSheet(sheet);
  const result = await workshop.draft(1);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.kept, true);
    assert.match(result.issues[0]!, /exemple 1/);
  }
  const writerCalls = calls.filter((c) => JSON.stringify(c.messages).includes("Rédacteur de spécifications"));
  assert.equal(writerCalls.length, 3);
  assert.doesNotMatch(JSON.stringify(writerCalls[0]!.messages), /version_precedente/);
  assert.match(JSON.stringify(writerCalls[2]!.messages), /<version_precedente>/);
  assert.equal(readFileSync(project.rejectedSpecificationPath, "utf8"), good);
  assert.ok(project.readJournal().some((e) => e.kind === "specDraftKept"));
});

test("rédaction : le brouillon refusé est relisible, et la relance repart de lui puis le supprime", async () => {
  const project = await newProject();
  const good = MASTERMIND.replace(/## 10\. Décisions ouvertes[\s\S]*$/, "## 10. Décisions ouvertes\n\n- Aucune\n");
  const calls: Array<{ model: string; messages: unknown[] }> = [];
  const llm = fakeLlm([
    { markdown: good },
    { examples: [{ id: "3", expectedInSpec: "a", recomputed: "b", matches: false }] },
    { markdown: good },
    { examples: [{ id: "1", expectedInSpec: "a", recomputed: "a", matches: true }] },
    { compliant: true, issues: [] },
    { decision: "accept" },
  ], calls);
  const workshop = new SpecWorkshop({ project, llm, guardian: new Guardian({ llm }), exampleSpecPath: SPEC });
  assert.equal(workshop.rejectedDraft(), undefined);
  assert.equal((await workshop.draft(1)).ok, false);
  const kept = workshop.rejectedDraft()!;
  assert.equal(kept.markdown, good);
  assert.match(kept.issues[0]!, /exemple 3/);
  const result = await workshop.draft(4, kept);
  assert.equal(result.ok, true);
  assert.equal(workshop.rejectedDraft(), undefined);
  const repairCall = calls.filter((c) => JSON.stringify(c.messages).includes("Rédacteur de spécifications")).at(-1)!;
  assert.match(JSON.stringify(repairCall.messages), /<version_precedente>[\s\S]*exemple 3/);
});

test("rédaction : une correction moins avancée n'écrase pas le brouillon gardé, une remarque vide donne une consigne générique", async () => {
  const project = await newProject();
  const good = MASTERMIND.replace(/## 10\. Décisions ouvertes[\s\S]*$/, "## 10. Décisions ouvertes\n\n- Aucune\n");
  const lintBad = `${good}\n## 11. Notes\n\nOn peut jouer en ligne avec un ami.\n`;
  const calls: Array<{ model: string; messages: unknown[] }> = [];
  const llm = fakeLlm([
    { markdown: good },
    { examples: [{ id: "3", expectedInSpec: "a", recomputed: "b", matches: false }] },
    ...Array.from({ length: 5 }, () => ({ markdown: lintBad })),
  ], calls);
  const workshop = new SpecWorkshop({ project, llm, guardian: new Guardian({ llm }), exampleSpecPath: SPEC });
  assert.equal((await workshop.draft(1)).ok, false);
  assert.equal(workshop.rejectedDraft()?.rank, 1);
  const result = await workshop.draft(1, { markdown: good, issues: [], rank: 1 });
  assert.equal(result.ok, false);
  assert.equal(readFileSync(project.rejectedSpecificationPath, "utf8"), good, "le meilleur brouillon est conservé");
  const writer = calls.filter((c) => JSON.stringify(c.messages).includes("Rédacteur de spécifications")).at(1)!;
  assert.match(JSON.stringify(writer.messages), /Aucune remarque précise/);
});

test("rédaction : Gardien indisponible, la spécification contrôlée est gardée pour une relance", async () => {
  const project = await newProject();
  const good = MASTERMIND.replace(/## 10\. Décisions ouvertes[\s\S]*$/, "## 10. Décisions ouvertes\n\n- Aucune\n");
  const llm = fakeLlm([
    { markdown: good },
    { examples: [{ id: "1", expectedInSpec: "a", recomputed: "a", matches: true }] },
    { compliant: true, issues: [] },
  ]);
  const unavailable = { check: async () => ({ decision: "unavailable" as const }) } as unknown as Guardian;
  const workshop = new SpecWorkshop({ project, llm, guardian: unavailable, exampleSpecPath: SPEC });
  const result = await workshop.draft(1);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.kept, true);
  assert.equal(workshop.rejectedDraft()?.markdown, good);
  assert.equal(workshop.rejectedDraft()?.rank, 3);
});

test("style : toutes les couleurs proposées respectent le contraste AA dans les deux thèmes", () => {
  for (const color of Object.keys(INTERFACE_COLORS)) {
    const tokens = tokensFromChoices({ mood: "espace", color, buttons: "pill", animations: "calm" });
    assert.deepEqual(checkContrast(tokens), [], color);
  }
  assert.equal(tokensFromChoices({ mood: "?", color: "inconnue", buttons: "?", animations: "lively" }).buttonShape, "rounded");
});

test("maquettes : formes accessibles, nom échappé, cibles de 48 px", () => {
  const html = renderMockups({ tokens: tokensFromChoices({ mood: "océan", color: "ocean", buttons: "rounded", animations: "calm" }), gameName: "<Super> jeu" });
  assert.match(html, /aria-label="orange, cercle"/);
  assert.match(html, /&lt;Super&gt; jeu/);
  assert.match(html, /min-height:48px/);
  assert.doesNotMatch(html, /<img|https?:\/\//);
});

test("style : la rédaction produit jetons, design.md et maquettes", async () => {
  const project = await newProject(true);
  const llm = fakeLlm([{ markdown: "# Design\n\nAmbiance spatiale, boutons très arrondis, plateau centré sur un fond étoilé dessiné." }, { decision: "accept" }]);
  const design = new DesignWorkshop({ project, llm, guardian: new Guardian({ llm }) });
  const sheet = design.files.readSheet(DESIGN_SLOTS);
  Object.assign(sheet.slots, { gameName: { value: "Code Galaxie", status: "confirmed" }, mood: { value: "espace", status: "confirmed" }, color: { value: "magic", status: "confirmed" }, buttons: { value: "pill", status: "confirmed" }, animations: { value: "lively", status: "confirmed" }, icon: { value: "étoile bleue", status: "confirmed" } });
  design.files.writeSheet(sheet);
  const result = await design.draft();
  assert.equal(result.ok, true);
  assert.equal(JSON.parse(readFileSync(project.designTokensPath, "utf8")).light.primary, "#6B3FA0");
  assert.ok(existsSync(design.mockupPath));
  assert.match(readFileSync(design.mockupPath, "utf8"), /Code Galaxie/);
});

test("retours : les idées impossibles vont dans la boîte à idées, les autres deviennent des propositions", async () => {
  const project = await newProject(true);
  const llm = fakeLlm([
    { decision: "accept" }, { decision: "accept" },
    { proposals: [{ kind: "rule", kidText: "Ajouter un niveau très difficile", change: "Préréglage Expert : longueur 6, 8 couleurs" }, { kind: "outOfScope", kidText: "Jouer en ligne avec tes copains", change: "-" }] },
    { decision: "accept" },
  ]);
  const guardian = new Guardian({ llm });
  const feedback = new FeedbackWorkshop({ project, llm, guardian, design: new DesignWorkshop({ project, llm, guardian }) });
  const result = await feedback.submit({ smiley: 5, loved: "les couleurs", wish: "un niveau plus dur et jouer en ligne" });
  assert.equal(result.proposals.length, 1);
  assert.equal(result.proposals[0]?.id, "p1");
  assert.deepEqual(result.ideasForLater, ["Jouer en ligne avec tes copains"]);
  assert.match(readFileSync(project.ideasForLaterPath, "utf8"), /en ligne/);
});

test("retours : la boîte à idées cumule les envois, sans doublon ni identifiant réutilisé", async () => {
  const project = await newProject(true);
  const sent: string[] = [];
  const idea = (kidText: string) => ({ kind: "bug", kidText, change: kidText });
  const answers = [[idea("Un bouton rejouer"), idea("Un niveau facile")], [idea("un bouton rejouer !"), idea("Des étoiles")]];
  const llm = fakeLlm([]);
  llm.chatJson = async (_role, messages) => {
    sent.push(messages.at(-1)!.content as string);
    return { proposals: answers.shift() } as never;
  };
  const guardian = new Guardian();
  guardian.check = async () => ({ decision: "accept", source: "model" }) as never;
  const feedback = new FeedbackWorkshop({ project, llm, guardian, design: new DesignWorkshop({ project, llm, guardian }) });
  await feedback.submit({ smiley: 4 });
  feedback.forget("p2");
  const second = await feedback.submit({ smiley: 4 });
  assert.deepEqual(second.proposals.map((p) => p.id), ["p3"]);
  assert.deepEqual(feedback.readIdeas().map((p) => [p.id, p.kidText]), [["p1", "Un bouton rejouer"], ["p3", "Des étoiles"]]);
  assert.match(sent[1]!, /<boite_a_idees>\n- Un bouton rejouer\n<\/boite_a_idees>/);
});

test("retours : un plantage d'avant la dernière construction n'est plus envoyé à l'Analyste", async () => {
  const project = await newProject(true);
  const sent: string[] = [];
  const llm = fakeLlm([]);
  llm.chatJson = async (_role, messages) => {
    sent.push(messages.at(-1)!.content as string);
    return { proposals: [] } as never;
  };
  const guardian = new Guardian();
  guardian.check = async () => ({ decision: "accept", source: "model" }) as never;
  const feedback = new FeedbackWorkshop({ project, llm, guardian, design: new DesignWorkshop({ project, llm, guardian }) });
  project.journal({ kind: "build", iteration: 1 });
  project.journal({ kind: "gameClosed", crashed: true, stderrTail: "vieux plantage" });
  await feedback.submit({ smiley: 3 });
  project.journal({ kind: "build", iteration: 2 });
  await feedback.submit({ smiley: 3 });
  assert.match(sent[0]!, /vieux plantage/);
  assert.doesNotMatch(sent[1]!, /vieux plantage/);
});

test("retours : Gardien indisponible, l'enfant est invité à réessayer et non à reformuler", async () => {
  const project = await newProject(true);
  const llm = fakeLlm([]);
  const guardian = new Guardian();
  const feedback = new FeedbackWorkshop({ project, llm, guardian, design: new DesignWorkshop({ project, llm, guardian }) });
  const result = await feedback.submit({ smiley: 5, loved: "les couleurs" });
  assert.match(result.kidMessage ?? "", /petite pause/);
  assert.deepEqual(result.proposals, []);
});

test("entretien : la consigne liste les cases restantes, relance la confirmation puis annonce la fin", async () => {
  const project = await newProject();
  const calls: Array<{ model: string; messages: unknown[] }> = [];
  const llm = fakeLlm([
    { decision: "accept" }, { reply: "Et le but ?", quickReplies: [], slotUpdates: [{ slot: "idea", value: "code secret", status: "proposed" }, { slot: "goal", value: "trouver le code", status: "proposed" }] }, { decision: "accept" },
    { decision: "accept" }, { reply: "Ok", quickReplies: [], slotUpdates: [] }, { decision: "accept" },
    { decision: "accept" }, { reply: "Ok", quickReplies: [], slotUpdates: [] }, { decision: "accept" },
    { decision: "accept" }, { reply: "Ok", quickReplies: [], slotUpdates: [] }, { decision: "accept" },
  ], calls);
  const workshop = new SpecWorkshop({ project, llm, guardian: new Guardian({ llm }), exampleSpecPath: SPEC });
  for (const text of ["a", "b", "c", "d"]) await workshop.message(text);
  const prompts = calls.map((c) => JSON.stringify(c.messages)).filter((m) => m.includes("Il reste à confirmer"));
  assert.equal(prompts.length, 4);
  assert.match(prompts[0]!, /Il reste à confirmer : idea \(Mon idée\), goal/);
  assert.match(prompts.at(-1)!, /C'est bien ça/);

  const sheet = workshop.files.readSheet(SPEC_SLOTS);
  for (const s of SPEC_SLOTS) sheet.slots[s.id] = { value: "ok", status: "confirmed" };
  assert.match(remainingText(sheet, SPEC_SLOTS, SPEC_FINISH_LABEL), /Vérifier et sauvegarder la fiche du jeu/);
});

test("entretien : un second message pendant un tour est refusé", async () => {
  const { BusyError, Factory } = await import("../src/factory.ts");
  const f = Object.create(Factory.prototype) as unknown as { interviewing: Set<string>; exclusiveTurn: <T>(s: string, r: () => Promise<T>) => Promise<T> };
  f.interviewing = new Set();
  let release!: () => void;
  const first = f.exclusiveTurn("p", () => new Promise<void>((r) => { release = r; }));
  await assert.rejects(f.exclusiveTurn("p", async () => {}), BusyError);
  release();
  await first;
  await f.exclusiveTurn("p", async () => {});
});

test("entretien : une case renvoyée « proposée » à chaque tour déclenche quand même la confirmation", async () => {
  const project = await newProject();
  const calls: Array<{ model: string; messages: unknown[] }> = [];
  const update = { reply: "Ok", quickReplies: [], slotUpdates: [{ slot: "idea", value: "code secret", status: "proposed" }, { slot: "goal", value: "trouver le code", status: "proposed" }] };
  const llm = fakeLlm(Array.from({ length: 4 }, () => [{ decision: "accept" }, update, { decision: "accept" }]).flat(), calls);
  const workshop = new SpecWorkshop({ project, llm, guardian: new Guardian({ llm }), exampleSpecPath: SPEC });
  for (const text of ["a", "b", "c", "d"]) await workshop.message(text);
  const prompts = calls.map((c) => JSON.stringify(c.messages)).filter((m) => m.includes("Il reste à confirmer"));
  assert.match(prompts.at(-1)!, /C'est bien ça/);
});

test("linter : une exclusion écrite (« pas de sons », « rien en ligne ») et le possessif « son tour » ne sont pas des faits interdits", () => {
  const base = MASTERMIND.replace(/## 10\. Décisions ouvertes[\s\S]*$/, "## 10. Décisions ouvertes\n\n- Aucune\n");
  const ok = `${base}\n## 11. Notes\n\nChaque joueur joue son tour. Pas de sons ni d'indices. Rien en ligne. La partie est hors ligne, sans serveur. Le cheval avance en ligne droite jusqu'à la ligne d'arrivée.\n`;
  assert.deepEqual(lintSpecification(ok), []);
  const bad = lintSpecification(`${base}\n## 11. Notes\n\nOn peut jouer en ligne avec un ami. Le son retentit à la victoire.\n`);
  const details = bad.filter((i) => i.code === "forbiddenTerm").map((i) => i.detail);
  assert.equal(details.length, 2);
  assert.match(details[0]!, /Phrase concernée/);
});

test("entretien : « oui » confirme la case en cours avant l'appel LLM, qui ne peut pas la repasser en « proposée »", async () => {
  assert.ok(isAffirmative("Oui, c'est exactement ça"));
  assert.ok(isAffirmative("Oui, c’est bon"));
  assert.ok(!isAffirmative("Oui mais avec 4 chevaux"));
  assert.ok(!isAffirmative("Non, je veux changer"));
  const project = await newProject();
  const calls: Array<{ model: string; messages: unknown[] }> = [];
  const llm = fakeLlm([
    { decision: "accept" }, { reply: "Tu gagnes en trouvant le code, c'est bien ça ?", quickReplies: ["Oui, c'est ça"], slotUpdates: [{ slot: "idea", value: "code secret", status: "proposed" }, { slot: "goal", value: "trouver le code", status: "proposed" }] }, { decision: "accept" },
    { decision: "accept" }, { reply: "Et comment on joue ?", quickReplies: [], slotUpdates: [{ slot: "goal", value: "trouver le code", status: "proposed" }] }, { decision: "accept" },
  ], calls);
  const workshop = new SpecWorkshop({ project, llm, guardian: new Guardian({ llm }), exampleSpecPath: SPEC });
  await workshop.message("un jeu de code secret");
  const turn = await workshop.message("Oui, c'est ça");
  assert.equal(turn.sheet.slots.goal?.status, "confirmed");
  const second = JSON.stringify(calls.filter((c) => JSON.stringify(c.messages).includes("Il reste à confirmer")).at(-1)!.messages);
  assert.match(second, /Pose ta prochaine question sur la première : turn/);
});

test("entretien : le Gardien ne bloque pas un message jugé seulement « hors périmètre »", async () => {
  const project = await newProject();
  const llm = fakeLlm([
    { decision: "rephrase", category: "outOfScope", kidMessage: "Peux-tu préciser ton idée de jeu ?" },
    { reply: "Top, on garde les pièges !", quickReplies: [], slotUpdates: [] },
    { decision: "accept" },
  ]);
  const workshop = new SpecWorkshop({ project, llm, guardian: new Guardian({ llm }), exampleSpecPath: SPEC });
  const turn = await workshop.message("Case piège");
  assert.equal(turn.reply, "Top, on garde les pièges !");
  assert.equal(turn.guardian, undefined);
});

test("linter : « indices » au sens de positions de tableau est accepté, l'aide au joueur reste refusée", () => {
  const base = MASTERMIND.replace(/## 10\. Décisions ouvertes[\s\S]*$/, "## 10. Décisions ouvertes\n\n- Aucune\n");
  assert.deepEqual(lintSpecification(`${base}\n## 11. Notes\n\nLes positions du chemin utilisent les indices \`0\` à \`23\`. Les indices de tableau commencent à zéro.\n`), []);
  const bad = lintSpecification(`${base}\n## 11. Notes\n\nLe jeu donne des indices au joueur.\n`);
  assert.equal(bad.filter((i) => i.code === "forbiddenTerm").length, 1);
});

test("linter : la spécification doit être purement fonctionnelle (blocs de code et détails techniques refusés)", () => {
  const base = MASTERMIND.replace(/## 10\. Décisions ouvertes[\s\S]*$/, "## 10. Décisions ouvertes\n\n- Aucune\n");
  assert.deepEqual(lintSpecification(base), []);
  const withCode = lintSpecification(`${base}\n## 11. Notes\n\n\`\`\`dart\nclass Code {}\n\`\`\`\n`).map((i) => i.code);
  assert.ok(withCode.includes("codeInSpec"));
  const withPath = lintSpecification(base.replace("## 9. Hors", "Les fichiers sont dans lib/core/code.dart.\n\n## 9. Hors")).map((i) => i.code);
  assert.ok(withPath.includes("technicalDetail"));
});

test("linter : le français courant n'est pas un détail technique, et tous les noms de code sont listés d'un coup", () => {
  const base = MASTERMIND.replace(/## 10\. Décisions ouvertes[\s\S]*$/, "## 10. Décisions ouvertes\n\n- Aucune\n");
  assert.deepEqual(lintSpecification(`${base}\n## 11. Notes\n\nLe score final dépend du niveau. Chaque joueur(s) : voir plus haut ;\n`), []);
  const bad = lintSpecification(`${base}\n## 11. Notes\n\nVoir lib/core/a.dart et computeScore(x) : entier, puis skyBlue.\n\n| Couleur |\n|---|\n| skyBlue |\n`).filter((i) => i.code === "technicalDetail");
  assert.equal(bad.length, 1);
  for (const name of ["lib/core/a.dart", "computeScore(x) :", "skyBlue"]) assert.ok(bad[0]?.detail.includes(name), name);
});

test("rédaction : une incohérence de fond est posée à l'enfant, sa réponse corrige le brouillon gardé", async () => {
  const project = await newProject();
  const good = MASTERMIND.replace(/## 10\. Décisions ouvertes[\s\S]*$/, "## 10. Décisions ouvertes\n\n- Aucune\n");
  const calls: Array<{ model: string; messages: unknown[] }> = [];
  const llm = fakeLlm([
    { markdown: good },
    { examples: [{ id: "1", expectedInSpec: "4/0", recomputed: "4/0", matches: true }] },
    { compliant: false, issues: [{ issue: "L'égalité n'est pas définie.", question: "Si vous finissez à égalité, qui gagne ?", answers: ["Personne", "On rejoue"], slots: ["win"] }] },
    { decision: "accept" }, // question relue par le Gardien
    { decision: "accept" }, // message de l'enfant
    { reply: "Merci, c'est noté !", quickReplies: [], slotUpdates: [{ slot: "win", value: "égalité : on rejoue", status: "proposed" }], answeredClarification: true },
    { decision: "accept" }, // réponse relue
    { markdown: good },
    { examples: [{ id: "1", expectedInSpec: "4/0", recomputed: "4/0", matches: true }] },
    { compliant: true, issues: [] },
    { decision: "accept" },
  ], calls);
  const workshop = new SpecWorkshop({ project, llm, guardian: new Guardian({ llm }), exampleSpecPath: SPEC });
  const sheet = workshop.files.readSheet(SPEC_SLOTS);
  for (const s of SPEC_SLOTS) sheet.slots[s.id] = { value: "ok", status: "confirmed" };
  workshop.files.writeSheet(sheet);

  const first = await workshop.draft(undefined, undefined, { askChild: true });
  assert.equal(first.ok, false);
  if (first.ok) return;
  assert.equal(first.clarifications?.length, 1);
  assert.equal(workshop.hasOpenClarification(), true);
  const history = workshop.files.readHistory(0);
  assert.equal(history.at(-1)?.text, "Si vous finissez à égalité, qui gagne ?");
  assert.deepEqual(history.at(-1)?.quickReplies, ["Personne", "On rejoue"]);
  assert.ok(workshop.rejectedDraft(), "le brouillon est gardé pour l'adulte");

  const turn = await workshop.message("On rejoue");
  assert.match(turn.reply, /Touche à nouveau sur « Vérifier et sauvegarder la fiche du jeu »/);
  assert.deepEqual(turn.quickReplies, []);
  assert.equal(workshop.hasOpenClarification(), false);
  assert.equal(turn.sheet.slots.win!.status, "confirmed");
  assert.equal(turn.sheet.slots.win!.value, "égalité : on rejoue");

  const seed = workshop.clarifiedSeed()!;
  assert.match(seed.issues[0]!, /On rejoue/);
  const second = await workshop.draft(undefined, seed, { askChild: true });
  assert.equal(second.ok, true);
  assert.equal(workshop.readClarifications(), undefined);
  assert.equal(workshop.rejectedDraft(), undefined);
  const writer = calls.filter((c) => JSON.stringify(c.messages).includes("Rédacteur de spécifications")).at(-1)!;
  assert.match(JSON.stringify(writer.messages), /<version_precedente>[\s\S]*On rejoue/);
});

test("rédaction : les suggestions de la question de clarification suivante sont conservées", async () => {
  const project = await newProject();
  const good = MASTERMIND.replace(/## 10\. Décisions ouvertes[\s\S]*$/, "## 10. Décisions ouvertes\n\n- Aucune\n");
  const llm = fakeLlm([
    { markdown: good },
    { examples: [{ id: "1", expectedInSpec: "4/0", recomputed: "4/0", matches: true }] },
    { compliant: false, issues: [
      { issue: "Égalité ?", question: "Si égalité, qui gagne ?", answers: ["Personne", "On rejoue"], slots: ["win"] },
      { issue: "Durée ?", question: "Combien de manches ?", answers: ["Une", "Trois"], slots: [] },
    ] },
    { decision: "accept" }, // question 1 relue
    { decision: "accept" }, // question 2 relue
    { decision: "accept" }, // message de l'enfant
    { reply: "Merci ! Combien de manches ?", quickReplies: ["Une", "Trois"], slotUpdates: [], answeredClarification: true },
    { decision: "accept" },
  ]);
  const workshop = new SpecWorkshop({ project, llm, guardian: new Guardian({ llm }), exampleSpecPath: SPEC });
  const sheet = workshop.files.readSheet(SPEC_SLOTS);
  for (const s of SPEC_SLOTS) sheet.slots[s.id] = { value: "ok", status: "confirmed" };
  workshop.files.writeSheet(sheet);
  const first = await workshop.draft(undefined, undefined, { askChild: true });
  assert.ok(!first.ok && first.clarifications?.length === 2);
  const turn = await workshop.message("On rejoue");
  assert.doesNotMatch(turn.reply, /Touche à nouveau/);
  assert.deepEqual(turn.quickReplies, ["Une", "Trois"]);
});

test("rédaction : pas de plafond de tours ni de questions, la question a trois temps", async () => {
  const project = await newProject();
  const good = MASTERMIND.replace(/## 10\. Décisions ouvertes[\s\S]*$/, "## 10. Décisions ouvertes\n\n- Aucune\n");
  const bad = { examples: [{ id: "1", expectedInSpec: "a", recomputed: "b", matches: false }] };
  const llm = fakeLlm([
    { markdown: good }, bad, { decision: "accept" },
    { markdown: good }, bad, { decision: "accept" },
    { markdown: good }, bad, { decision: "accept" },
  ]);
  const workshop = new SpecWorkshop({ project, llm, guardian: new Guardian({ llm }), exampleSpecPath: SPEC });
  for (let i = 0; i < 3; i++) {
    const r = await workshop.draft(1, undefined, { askChild: true });
    assert.ok(!r.ok && r.clarifications, `tour ${i + 1}`);
  }
  const q = workshop.readClarifications()!.items[0]!.question;
  assert.match(q, /ta fiche dit que le résultat est « a »[\s\S]*je trouve « b »[\s\S]*Dans cette situation, que doit-il se passer/);
});

test("rédaction : la soupape de tours referme la boucle de clarification", async () => {
  const project = await newProject();
  const good = MASTERMIND.replace(/## 10\. Décisions ouvertes[\s\S]*$/, "## 10. Décisions ouvertes\n\n- Aucune\n");
  const bad = { examples: [{ id: "1", expectedInSpec: "a", recomputed: "b", matches: false }] };
  const script: unknown[] = [];
  for (let i = 0; i < 11; i++) script.push({ markdown: good }, bad, { decision: "accept" });
  const llm = fakeLlm(script as never);
  const workshop = new SpecWorkshop({ project, llm, guardian: new Guardian({ llm }), exampleSpecPath: SPEC });
  for (let i = 0; i < 10; i++) {
    const r = await workshop.draft(1, undefined, { askChild: true });
    assert.ok(!r.ok && r.clarifications, `tour ${i + 1}`);
  }
  const last = await workshop.draft(1, undefined, { askChild: true });
  assert.ok(!last.ok && !last.clarifications && last.kept);
});

test("rédaction : une remarque sans question reçoit une question en trois temps par un second appel", async () => {
  const project = await newProject();
  const good = MASTERMIND.replace(/## 10\. Décisions ouvertes[\s\S]*$/, "## 10. Décisions ouvertes\n\n- Aucune\n");
  const llm = fakeLlm([
    { markdown: good },
    { examples: [{ id: "1", expectedInSpec: "4/0", recomputed: "4/0", matches: true }] },
    { compliant: false, issues: ["La fin de partie est floue."] },
    { issues: [{ issue: "La fin de partie est floue.", situation: "Tous les pions sont posés.", unclear: "Je ne sais pas si la partie continue.", ask: "Que se passe-t-il alors ?", answers: ["Elle s'arrête", "Elle continue"], slots: ["win"] }] },
    { decision: "accept" },
  ]);
  const workshop = new SpecWorkshop({ project, llm, guardian: new Guardian({ llm }), exampleSpecPath: SPEC });
  const r = await workshop.draft(undefined, undefined, { askChild: true });
  assert.ok(!r.ok && r.clarifications?.length === 1);
  assert.equal(workshop.readClarifications()!.items[0]!.question, "Tous les pions sont posés. Je ne sais pas si la partie continue. Que se passe-t-il alors ?");
});

test("fiche de style : libellés français pour les choix fermés", () => {
  assert.equal(displayDesignValue("color", "forest"), "Vert forêt");
  assert.equal(displayDesignValue("animations", "lively"), "Joyeuses");
  assert.equal(displayDesignValue("buttons", "pill"), "Très arrondis");
  assert.equal(displayDesignValue("buttons", "Carrés"), "Carrés");
  assert.equal(displayDesignValue("color", "un bleu à moi"), "un bleu à moi");
  assert.equal(displayDesignValue("mood", "espace"), "espace");
  assert.equal(tokensFromChoices({ mood: "espace", color: "Vert forêt", buttons: "Très arrondis", animations: "Joyeuses" }).animationMs, 280);
});

test("suggestions : le libellé du bouton de fin est retiré, les autres restent", () => {
  assert.deepEqual(withoutFinishLabels(["Vérifier et sauvegarder le style", "Je change la couleur"]), ["Je change la couleur"]);
  assert.deepEqual(withoutFinishLabels(["vérifier et sauvegarder le STYLE", SPEC_FINISH_LABEL.toUpperCase(), "Oui"]), ["Oui"]);
  assert.deepEqual(withoutFinishLabels([DESIGN_FINISH_LABEL]), []);
  assert.deepEqual(withoutFinishLabels(["Vérifier et sauvegarder", "Oui, c'est ça"]), ["Oui, c'est ça"]);
  assert.deepEqual(withoutFinishLabels(["Vérifier et sauvegarder plus tard", "Vérifier et"]), ["Vérifier et sauvegarder plus tard", "Vérifier et"]);
});

test("suggestions : aucune quand la fiche est complète (fiche du jeu et style)", async () => {
  for (const kind of ["spec", "design"] as const) {
    const project = await newProject();
    const llm = fakeLlm([
      { decision: "accept" },
      { reply: "Super ! Ta fiche est complète et prête.", quickReplies: ["Vérifier et sauvegarder", "Autre chose"], slotUpdates: [] },
      { decision: "accept" },
    ]);
    const guardian = new Guardian({ llm });
    const workshop = kind === "spec" ? new SpecWorkshop({ project, llm, guardian, exampleSpecPath: SPEC }) : new DesignWorkshop({ project, llm, guardian });
    const slots = kind === "spec" ? SPEC_SLOTS : DESIGN_SLOTS;
    const sheet = workshop.files.readSheet(slots);
    for (const s of slots) sheet.slots[s.id] = { value: "ok", status: "confirmed" };
    workshop.files.writeSheet(sheet);
    const turn = await workshop.message("c'est bon");
    assert.equal(turn.complete, true);
    assert.deepEqual(turn.quickReplies, [], kind);
  }
});

async function clarifiedWorkshop(script: unknown[]) {
  const project = await newProject();
  const good = MASTERMIND.replace(/## 10\. Décisions ouvertes[\s\S]*$/, "## 10. Décisions ouvertes\n\n- Aucune\n");
  const llm = fakeLlm([
    { markdown: good },
    { examples: [{ id: "1", expectedInSpec: "4/0", recomputed: "4/0", matches: true }] },
    { compliant: false, issues: [
      { issue: "Égalité ?", question: "Si égalité, qui gagne ?", answers: ["Personne", "On rejoue"], slots: ["win"] },
      { issue: "Durée ?", question: "Combien de manches ?", answers: ["Une", "Trois"], slots: [] },
    ] },
    { decision: "accept" },
    { decision: "accept" },
    ...script,
  ] as never);
  const workshop = new SpecWorkshop({ project, llm, guardian: new Guardian({ llm }), exampleSpecPath: SPEC });
  const sheet = workshop.files.readSheet(SPEC_SLOTS);
  for (const s of SPEC_SLOTS) sheet.slots[s.id] = { value: "ok", status: "confirmed" };
  workshop.files.writeSheet(sheet);
  const first = await workshop.draft(undefined, undefined, { askChild: true });
  assert.ok(!first.ok && first.clarifications?.length === 2);
  return workshop;
}

test("clarification : la question suivante est rétablie par le code si le LLM l'oublie", async () => {
  const workshop = await clarifiedWorkshop([
    { decision: "accept" },
    { reply: "Merci ! Ta fiche est complète : touche le bouton « Vérifier et sauvegarder la fiche du jeu ».", quickReplies: [], slotUpdates: [], answeredClarification: true },
    { decision: "accept" },
  ]);
  const turn = await workshop.message("On rejoue");
  assert.match(turn.reply, /Combien de manches \?$/);
  assert.doesNotMatch(turn.reply, /Vérifier et sauvegarder/);
  assert.deepEqual(turn.quickReplies, ["Une", "Trois"]);
  const last = workshop.files.readHistory(0).at(-1)!;
  assert.equal(last.text, turn.reply);
  assert.deepEqual(last.quickReplies, ["Une", "Trois"]);
});

test("clarification : un message qui ne répond pas laisse la question ouverte et la redemande", async () => {
  const workshop = await clarifiedWorkshop([
    { decision: "accept" },
    { reply: "Une égalité, c'est quand les deux joueurs ont le même score.", quickReplies: [], slotUpdates: [{ slot: "win", value: "modifié à tort", status: "confirmed" }], answeredClarification: false },
    { decision: "accept" },
  ]);
  const turn = await workshop.message("c'est quoi une égalité");
  assert.equal(turn.reply, "Une égalité, c'est quand les deux joueurs ont le même score. Si égalité, qui gagne ?");
  assert.deepEqual(turn.quickReplies, ["Personne", "On rejoue"]);
  assert.equal(workshop.readClarifications()!.items[0]!.answer, undefined);
  assert.equal(workshop.files.readHistory(0).at(-1)!.text, turn.reply);
  assert.equal(workshop.files.readSheet(SPEC_SLOTS).slots.win!.value, "ok", "la fiche n'est pas modifiée par un message qui n'est pas une réponse");
});

test("clarification : sans answeredClarification explicite, le message n'est pas une réponse", async () => {
  const workshop = await clarifiedWorkshop([
    { decision: "accept" },
    { reply: "Pose-moi ta question !", quickReplies: [], slotUpdates: [] },
    { decision: "accept" },
    { answered: false },
  ]);
  const turn = await workshop.message("c'est quoi une égalité");
  assert.match(turn.reply, /Si égalité, qui gagne \?$/);
  assert.equal(workshop.readClarifications()!.items[0]!.answer, undefined);
});

test("clarification : une réponse proposée est reconnue même si le LLM oublie answeredClarification", async () => {
  const workshop = await clarifiedWorkshop([
    { decision: "accept" },
    { reply: "Super, merci !", quickReplies: [], slotUpdates: [] },
    { decision: "accept" },
  ]);
  const turn = await workshop.message("on rejoue");
  assert.equal(workshop.readClarifications()!.items[0]!.answer, "on rejoue");
  assert.match(turn.reply, /Combien de manches \?$/);
});

test("clarification : flag absent et réponse libre, un appel dédié tranche", async () => {
  const workshop = await clarifiedWorkshop([
    { decision: "accept" },
    { reply: "Merci !", quickReplies: [], slotUpdates: [] },
    { decision: "accept" },
    { answered: true },
  ]);
  await workshop.message("le premier à jouer gagne");
  assert.equal(workshop.readClarifications()!.items[0]!.answer, "le premier à jouer gagne");
});

test("clarification : une réponse hésitante avec « ? » est reconnue", async () => {
  const workshop = await clarifiedWorkshop([
    { decision: "accept" },
    { reply: "Merci !", quickReplies: [], slotUpdates: [], answeredClarification: true },
    { decision: "accept" },
  ]);
  const turn = await workshop.message("On rejoue ?");
  assert.equal(workshop.readClarifications()!.items[0]!.answer, "On rejoue ?");
  assert.match(turn.reply, /Combien de manches \?$/);
});

test("clarification : une question avec « ? » est refusée sans reprendre l'accusé du LLM", async () => {
  const workshop = await clarifiedWorkshop([
    { decision: "accept" },
    { reply: "Merci, c'est noté !", quickReplies: [], slotUpdates: [], answeredClarification: true },
    { decision: "accept" },
    { answered: false },
  ]);
  const turn = await workshop.message("c'est quoi une égalité ?");
  assert.equal(turn.reply, "Si égalité, qui gagne ?");
  assert.equal(workshop.readClarifications()!.items[0]!.answer, undefined);
});

test("clarification : juge en panne, aucun refus compté et indice donné", async () => {
  const workshop = await clarifiedWorkshop([
    { decision: "accept" },
    { reply: "Hum.", quickReplies: [], slotUpdates: [] },
    { decision: "accept" },
    { not: "valide" },
    { not: "valide" },
    { not: "valide" },
    { not: "valide" },
  ]);
  const turn = await workshop.message("le premier à jouer gagne");
  assert.match(turn.reply, /Touche une des réponses proposées/);
  assert.equal(workshop.readClarifications()!.items[0]!.refusals, undefined);
});

test("clarification : une réponse proposée l'emporte sur answeredClarification: false", async () => {
  const workshop = await clarifiedWorkshop([
    { decision: "accept" },
    { reply: "Hum.", quickReplies: [], slotUpdates: [], answeredClarification: false },
    { decision: "accept" },
  ]);
  await workshop.message("Personne");
  assert.equal(workshop.readClarifications()!.items[0]!.answer, "Personne");
});

test("entretien : answeredClarification null est accepté, et « bouton » est détecté", async () => {
  const { mentionsFinishButton } = await import("../src/workshops/common.ts");
  assert.equal(mentionsFinishButton("Appuie sur le bouton en bas !"), true);
  assert.equal(mentionsFinishButton("Combien de manches ?"), false);
  const { turnSchema } = await import("../src/workshops/common.ts");
  assert.equal(turnSchema.parse({ reply: "Salut", answeredClarification: null }).reply, "Salut");
});

test("clarification : après deux messages non reconnus, l'enfant est invité à toucher une réponse", async () => {
  const miss = [{ decision: "accept" }, { reply: "Hum.", quickReplies: [], slotUpdates: [], answeredClarification: false }, { decision: "accept" }];
  const workshop = await clarifiedWorkshop([...miss, ...miss]);
  const one = await workshop.message("bof");
  assert.doesNotMatch(one.reply, /Touche une des réponses/);
  const two = await workshop.message("bof bof");
  assert.match(two.reply, /Touche une des réponses proposées/);
  assert.equal(workshop.readClarifications()!.items[0]!.refusals, 2);
});

test("clarification : une question reformulée par le LLM n'est pas doublée", async () => {
  const workshop = await clarifiedWorkshop([
    { decision: "accept" },
    { reply: "Super ! Et combien de manches voulez-vous jouer ?", quickReplies: [], slotUpdates: [], answeredClarification: true },
    { decision: "accept" },
  ]);
  const turn = await workshop.message("On rejoue");
  assert.equal(turn.reply, "Merci ! Combien de manches ?");
});

test("clarification : la dernière réponse ne renvoie ni au bouton ni à une question", async () => {
  const workshop = await clarifiedWorkshop([
    { decision: "accept" },
    { reply: "Merci !", quickReplies: [], slotUpdates: [], answeredClarification: true },
    { decision: "accept" },
    { decision: "accept" },
    { reply: "Merci ! Touche « Vérifier et sauvegarder la fiche du jeu ».", quickReplies: [], slotUpdates: [], answeredClarification: true },
    { decision: "accept" },
  ]);
  await workshop.message("On rejoue");
  const turn = await workshop.message("Trois");
  assert.equal(turn.reply, "Merci, tout est clair maintenant ! Touche à nouveau sur « Vérifier et sauvegarder la fiche du jeu » pour que j'écrive ta fiche.");
  assert.equal(workshop.files.readHistory(0).at(-1)!.text, turn.reply);
});

test("clarification : le bouton de fin republie la question ouverte dans la discussion", async () => {
  const workshop = await clarifiedWorkshop([]);
  workshop.files.appendHistory(0, { from: "kid", text: "salut" });
  workshop.files.appendHistory(0, { from: "factory", text: "Bonjour !", quickReplies: [] });
  assert.equal(workshop.repostOpenClarification(), "Si égalité, qui gagne ?");
  assert.equal(workshop.files.readHistory(0).at(-1)!.text, "Si égalité, qui gagne ?");
  workshop.repostOpenClarification();
  assert.equal(workshop.files.readHistory(0).filter((e) => e.text === "Si égalité, qui gagne ?").length, 2, "pas de doublon consécutif");
});

const GOOD_SPEC = MASTERMIND.replace(/## 10\. Décisions ouvertes[\s\S]*$/, "## 10. Décisions ouvertes\n\n- Aucune\n");
const EXAMPLES_OK = { examples: [{ id: "1", expectedInSpec: "4/0", recomputed: "4/0", matches: true }] };
const ACCEPT = { decision: "accept" };
const TIE = { issue: "Égalité ?", question: "Si égalité, qui gagne ?", answers: ["Personne", "On rejoue"], slots: ["win"] };
const ROUNDS = { issue: "Durée ?", question: "Combien de manches ?", answers: ["Une", "Trois"], slots: ["goal"] };
const asks = (...issues: unknown[]) => ({ compliant: false, issues });
const childTurn = (slotUpdates: unknown[] = []) => [ACCEPT, { reply: "Merci !", quickReplies: [], slotUpdates, answeredClarification: true }, ACCEPT];
const promptsWith = (calls: Array<{ messages: unknown[] }>, marker: string) =>
  calls.map((c) => (c.messages as Array<{ content: string }>).map((m) => m.content).join("\n")).filter((m) => m.includes(marker));
const WRITER = "Tu es le Rédacteur de spécifications";
const CONTROLLER = "Tu es le Contrôleur de conformité";

async function decidingWorkshop(script: unknown[]) {
  const project = await newProject();
  const calls: Array<{ model: string; messages: unknown[] }> = [];
  const llm = fakeLlm(script, calls);
  const workshop = new SpecWorkshop({ project, llm, guardian: new Guardian({ llm }), exampleSpecPath: SPEC });
  const sheet = workshop.files.readSheet(SPEC_SLOTS);
  for (const s of SPEC_SLOTS) sheet.slots[s.id] = { value: "ok", status: "confirmed" };
  workshop.files.writeSheet(sheet);
  return { project, workshop, calls };
}

test("décisions : celles des séries précédentes restent connues du Rédacteur et du Contrôleur", async () => {
  const { workshop, calls } = await decidingWorkshop([
    { markdown: GOOD_SPEC }, EXAMPLES_OK, asks(TIE), ACCEPT,
    ...childTurn(),
    { markdown: GOOD_SPEC }, EXAMPLES_OK, asks(ROUNDS), ACCEPT,
    ...childTurn(),
    { markdown: GOOD_SPEC }, EXAMPLES_OK, { compliant: true, issues: [] }, ACCEPT,
  ]);
  await workshop.draft(undefined, undefined, { askChild: true });
  assert.doesNotMatch(calls.map((c) => JSON.stringify(c.messages)).join(), /decisions_de_l_enfant/, "aucune décision : prompts inchangés");
  await workshop.message("On rejoue");
  await workshop.draft(undefined, workshop.clarifiedSeed(), { askChild: true });
  assert.deepEqual(workshop.readClarifications()!.items.map((i) => i.question), [ROUNDS.question]);
  await workshop.message("Trois");
  const done = await workshop.draft(undefined, workshop.clarifiedSeed(), { askChild: true });
  assert.equal(done.ok, true);
  for (const marker of [WRITER, CONTROLLER]) {
    const last = promptsWith(calls, marker).at(-1)!;
    assert.match(last, /<decisions_de_l_enfant>[\s\S]*"reponse":"On rejoue"[\s\S]*"reponse":"Trois"/, marker);
  }
  assert.doesNotMatch(promptsWith(calls, "Tu recalcules").at(-1)!, /decisions_de_l_enfant/, "le recalcul reste indépendant");
  assert.deepEqual(workshop.readDecisions().map((d) => [d.answer, d.round, d.toReview]), [["On rejoue", 1, false], ["Trois", 2, false]], "conservées après la réussite");
});

test("décisions : une réponse survit à un échec du linter à la première tentative", async () => {
  const { workshop, calls } = await decidingWorkshop([
    { markdown: GOOD_SPEC }, EXAMPLES_OK, asks(TIE), ACCEPT,
    ...childTurn(),
    { markdown: MASTERMIND }, // refusée par le linter
    { markdown: GOOD_SPEC }, EXAMPLES_OK, { compliant: true, issues: [] }, ACCEPT,
  ]);
  await workshop.draft(undefined, undefined, { askChild: true });
  await workshop.message("On rejoue");
  assert.equal((await workshop.draft(undefined, workshop.clarifiedSeed(), { askChild: true })).ok, true);
  const prompts = promptsWith(calls, WRITER);
  assert.equal(prompts.length, 3);
  assert.match(prompts[2]!, /openDecisions/);
  assert.match(prompts[2]!, /"reponse":"On rejoue"/);
});

test("décisions : une question identique n'est pas reposée, le Rédacteur reçoit la réponse connue", async () => {
  const { workshop, calls } = await decidingWorkshop([
    { markdown: GOOD_SPEC }, EXAMPLES_OK, asks(TIE), ACCEPT,
    ...childTurn(),
    { markdown: GOOD_SPEC }, EXAMPLES_OK, asks({ ...TIE, question: "Si  égalité, QUI gagne ?" }),
    { markdown: GOOD_SPEC }, EXAMPLES_OK, { compliant: true, issues: [] }, ACCEPT,
  ]);
  await workshop.draft(undefined, undefined, { askChild: true });
  await workshop.message("On rejoue");
  assert.equal((await workshop.draft(undefined, workshop.clarifiedSeed(), { askChild: true })).ok, true);
  assert.match(promptsWith(calls, WRITER).at(-1)!, /L'enfant a déjà répondu à la question « Si égalité, qui gagne \? » : « On rejoue »/);
});

test("décisions : une spec qui contredit une décision est corrigée sans réinterroger l'enfant", async () => {
  const { workshop, calls } = await decidingWorkshop([
    { markdown: GOOD_SPEC }, EXAMPLES_OK, asks(TIE), ACCEPT,
    ...childTurn(),
    { markdown: GOOD_SPEC }, EXAMPLES_OK, asks({ issue: "La spec dit que personne ne gagne.", contradictsDecision: true }),
    { markdown: GOOD_SPEC }, EXAMPLES_OK, { compliant: true, issues: [] }, ACCEPT,
  ]);
  await workshop.draft(undefined, undefined, { askChild: true });
  await workshop.message("On rejoue");
  assert.equal((await workshop.draft(undefined, workshop.clarifiedSeed(), { askChild: true })).ok, true);
  assert.match(promptsWith(calls, WRITER).at(-1)!, /La spec dit que personne ne gagne/);
  assert.equal(promptsWith(calls, "Pour chaque problème de règle du jeu listé").length, 0);
});

test("décisions : une décision à revoir n'est plus imposée et sa question peut être reposée", async () => {
  const { workshop, calls } = await decidingWorkshop([
    { markdown: GOOD_SPEC }, EXAMPLES_OK, asks(TIE), ACCEPT,
    ...childTurn(),
    { markdown: GOOD_SPEC }, EXAMPLES_OK, asks(TIE), ACCEPT,
    ...childTurn(),
  ]);
  await workshop.draft(undefined, undefined, { askChild: true });
  await workshop.message("On rejoue");
  workshop.reopenSlotsFor("win");
  assert.equal(workshop.readDecisions()[0]!.toReview, true);
  const again = await workshop.draft(undefined, undefined, { askChild: true });
  assert.ok(!again.ok && again.clarifications?.length === 1);
  assert.match(promptsWith(calls, WRITER).at(-1)!, /<anciennes_decisions_a_revoir>[\s\S]*On rejoue/);
  assert.doesNotMatch(promptsWith(calls, CONTROLLER).at(-1)!, /On rejoue/);
  await workshop.message("Personne");
  assert.deepEqual(workshop.readDecisions().map((d) => [d.answer, d.toReview]), [["Personne", false]], "la nouvelle réponse remplace l'ancienne");
});

test("décisions : changer une case hors clarification met sa décision à revoir", async () => {
  const { workshop } = await decidingWorkshop([
    { markdown: GOOD_SPEC }, EXAMPLES_OK, asks(TIE, ROUNDS), ACCEPT, ACCEPT,
    ...childTurn(), ...childTurn(),
    ...childTurn([{ slot: "win", value: "à égalité, les deux gagnent", status: "confirmed" }]),
  ]);
  await workshop.draft(undefined, undefined, { askChild: true });
  await workshop.message("On rejoue");
  await workshop.message("Trois");
  assert.deepEqual(workshop.readDecisions().map((d) => d.toReview), [false, false]);
  await workshop.message("À égalité, les deux gagnent");
  assert.deepEqual(workshop.readDecisions().map((d) => d.toReview), [true, false]);
  const issues = workshop.clarifiedSeed()!.issues;
  assert.match(issues[0]!, /applique la fiche/);
  assert.doesNotMatch(issues[0]!, /On rejoue/);
  assert.match(issues[1]!, /« Trois »/);
});

test("décisions : un refus à la porte 1 garde l'historique, seules les cases rouvertes sont à revoir", async () => {
  const { Factory } = await import("../src/factory.ts");
  const { TEST_CONFIG } = await import("./helpers/fakeLlm.ts");
  for (const [reason, expected] of [["win", [true, false]], ["other", [false, false]]] as const) {
    const { project, workshop } = await decidingWorkshop([
      { markdown: GOOD_SPEC }, EXAMPLES_OK, asks(TIE, ROUNDS), ACCEPT, ACCEPT,
      ...childTurn(), ...childTurn(),
    ]);
    await workshop.draft(undefined, undefined, { askChild: true });
    await workshop.message("On rejoue");
    await workshop.message("Trois");
    project.setState({ ...project.readMeta().state, phase: "specGate" });
    const factory = new Factory({ ...TEST_CONFIG, projectsDir: join(project.root, "..") }, new NodeCommandRunner(), { env: { TEST_KEY: "k" } });
    await factory.specGate(project.readMeta().slug, { approved: false, reason, adultPresent: false });
    assert.equal(project.readMeta().state.phase, "specInterview");
    assert.equal(workshop.readClarifications(), undefined);
    assert.deepEqual(workshop.readDecisions().map((d) => d.toReview), expected, reason);
  }
});

const COMPLIANT = [{ compliant: true, issues: [] }, ACCEPT];
const answers = (workshop: SpecWorkshop) => workshop.readDecisions().map((d) => [d.answer, d.toReview]);
/** Première série : la question est posée, l'enfant répond. */
async function decided(issue: unknown, answer: string, after: unknown[], slotUpdates: unknown[] = []) {
  const ctx = await decidingWorkshop([{ markdown: GOOD_SPEC }, EXAMPLES_OK, asks(issue), ACCEPT, ...childTurn(slotUpdates), ...after]);
  await ctx.workshop.draft(undefined, undefined, { askChild: true });
  await ctx.workshop.message(answer);
  return ctx;
}

test("décisions : deux réponses contradictoires, la plus récente l'emporte pour le Rédacteur et le Contrôleur", async () => {
  const reworded = { ...TIE, question: "Que se passe-t-il à égalité ?" };
  const { workshop, calls } = await decided(TIE, "On rejoue", [
    { markdown: GOOD_SPEC }, EXAMPLES_OK, asks(reworded), ACCEPT,
    ...childTurn([{ slot: "win", value: "à égalité, personne ne gagne", status: "confirmed" }]),
    { markdown: GOOD_SPEC }, EXAMPLES_OK, ...COMPLIANT,
  ]);
  await workshop.draft(undefined, workshop.clarifiedSeed(), { askChild: true });
  await workshop.message("Personne");
  assert.equal((await workshop.draft(undefined, workshop.clarifiedSeed(), { askChild: true })).ok, true);
  for (const marker of [WRITER, CONTROLLER]) {
    const last = promptsWith(calls, marker).at(-1)!;
    assert.match(last, /si deux se contredisent, seule la plus récente compte/, marker);
    assert.match(last, /"reponse":"On rejoue"[\s\S]*"reponse":"Personne"/, marker);
  }
});

test("décisions : une case reformulée ou seulement proposée ne révoque pas la réponse", async () => {
  const win = (value: string, status: string) => childTurn([{ slot: "win", value, status }]);
  const { workshop } = await decided(TIE, "On rejoue", [
    ...win("A égalité on rejoue", "confirmed"),
    ...win("à égalité, les deux gagnent", "proposed"),
    ...win("à égalité, les deux gagnent", "confirmed"),
  ], [{ slot: "win", value: "À égalité, on rejoue.", status: "confirmed" }]);
  await workshop.message("merci");
  assert.deepEqual(answers(workshop), [["On rejoue", false]], "ponctuation, casse et accents ignorés");
  await workshop.message("et si les deux gagnaient");
  assert.deepEqual(answers(workshop), [["On rejoue", false]], "pas encore confirmé");
  await workshop.message("les deux gagnent");
  assert.deepEqual(answers(workshop), [["On rejoue", true]]);
});

test("décisions : une réponse révoquée n'est pas rejouée par les remarques gardées", async () => {
  const { workshop } = await decided(TIE, "On rejoue", [
    { markdown: GOOD_SPEC }, EXAMPLES_OK, asks(TIE, ROUNDS), ACCEPT,
    ...childTurn(),
    ...childTurn([{ slot: "win", value: "à égalité, les deux gagnent", status: "confirmed" }]),
  ]);
  await workshop.draft(undefined, workshop.clarifiedSeed(), { askChild: true });
  assert.deepEqual(workshop.readClarifications()!.otherIssues, ["[conformité] Égalité ?"]);
  await workshop.message("Trois");
  await workshop.message("les deux gagnent");
  assert.doesNotMatch(workshop.clarifiedSeed()!.issues.join("\n"), /On rejoue/);
  assert.doesNotMatch(workshop.rejectedDraft()!.issues.join("\n"), /On rejoue/);
});

test("décisions : la réponse sur un exemple ne s'applique pas à un autre exemple de même numéro", async () => {
  const wrong = { examples: [{ id: "2", expectedInSpec: "gagné", recomputed: "perdu", matches: false }] };
  const other = GOOD_SPEC.replace("| 2 | R G B Y | Y B G R |", "| 2 | R R G G | B B Y Y |");
  assert.notEqual(other, GOOD_SPEC);
  const { workshop } = await decidingWorkshop([
    { markdown: GOOD_SPEC }, wrong, ACCEPT, ...childTurn(),
    { markdown: other }, wrong, ACCEPT,
  ]);
  await workshop.draft(undefined, undefined, { askChild: true });
  await workshop.message("gagné");
  assert.match(workshop.readDecisions()[0]!.question, /Secret : R G B Y ; Proposition : Y B G R/);
  const second = await workshop.draft(undefined, workshop.clarifiedSeed(), { askChild: true });
  assert.ok(!second.ok && second.clarifications?.length === 1, "l'autre exemple est posé à l'enfant");
});

test("décisions : un exemple introuvable dans le tableau n'entre pas dans l'historique", async () => {
  const { workshop } = await decidingWorkshop([
    { markdown: GOOD_SPEC }, { examples: [{ id: "99", expectedInSpec: "gagné", recomputed: "perdu", matches: false }] }, ACCEPT, ...childTurn(),
  ]);
  await workshop.draft(undefined, undefined, { askChild: true });
  await workshop.message("gagné");
  assert.deepEqual(workshop.readDecisions(), []);
  assert.match(workshop.clarifiedSeed()!.issues[0]!, /« gagné »/, "la réponse corrige quand même le brouillon");
});

test("décisions : sans case précise ou sur un exemple, un changement de règle les met à revoir", async () => {
  const change = childTurn([{ slot: "win", value: "à égalité, les deux gagnent", status: "confirmed" }]);
  for (const slots of [[], ["examples"]]) {
    const { workshop } = await decided({ ...TIE, slots }, "On rejoue", change);
    await workshop.message("les deux gagnent");
    assert.deepEqual(answers(workshop), [["On rejoue", true]], JSON.stringify(slots));
    const reopened = await decided({ ...TIE, slots }, "On rejoue", []);
    reopened.workshop.reopenSlotsFor("win");
    assert.deepEqual(answers(reopened.workshop), [["On rejoue", true]], `porte 1 ${JSON.stringify(slots)}`);
  }
});

test("décisions : une remarque aux champs null est acceptée", async () => {
  const { workshop, calls } = await decided(TIE, "On rejoue", [
    { markdown: GOOD_SPEC }, EXAMPLES_OK,
    asks({ issue: "Contredit la décision.", situation: null, unclear: null, ask: null, question: null, answers: null, slots: null, contradictsDecision: true }),
    { markdown: GOOD_SPEC }, EXAMPLES_OK, ...COMPLIANT,
  ]);
  assert.equal((await workshop.draft(undefined, workshop.clarifiedSeed(), { askChild: true })).ok, true);
  assert.equal(promptsWith(calls, CONTROLLER).length, 3, "aucune relance de format");
});

test("décisions : le périmètre l'emporte sur une réponse qui en sort", async () => {
  const { workshop, calls } = await decided(TIE, "On rejoue et on met une musique", [{ markdown: GOOD_SPEC }, EXAMPLES_OK, ...COMPLIANT]);
  assert.equal((await workshop.draft(undefined, workshop.clarifiedSeed(), { askChild: true })).ok, true);
  for (const marker of [WRITER, CONTROLLER]) assert.match(promptsWith(calls, marker).at(-1)!, /Le périmètre de l'architecture l'emporte toujours sur une décision/, marker);
});

test("décisions : les réponses proposées sont transmises avec la réponse", async () => {
  const { workshop, calls } = await decided(TIE, "la deuxième", [{ markdown: GOOD_SPEC }, EXAMPLES_OK, ...COMPLIANT]);
  await workshop.draft(undefined, workshop.clarifiedSeed(), { askChild: true });
  for (const marker of [WRITER, CONTROLLER]) assert.match(promptsWith(calls, marker).at(-1)!, /"choix":\["Personne","On rejoue"\],"reponse":"la deuxième"/, marker);
  assert.match(promptsWith(calls, WRITER).at(-1)!, /« la deuxième » \(réponses proposées : « Personne », « On rejoue »\)/);
});

test("décisions : le second appel connaît les décisions et peut dire qu'un point est déjà tranché", async () => {
  const { workshop, calls } = await decided(TIE, "On rejoue", [
    { markdown: GOOD_SPEC }, EXAMPLES_OK, asks("La spec dit que personne ne gagne."),
    { issues: [{ issue: "La spec dit que personne ne gagne.", question: "Qui gagne à égalité ?", contradictsDecision: true }] },
    { markdown: GOOD_SPEC }, EXAMPLES_OK, ...COMPLIANT,
  ]);
  assert.equal((await workshop.draft(undefined, workshop.clarifiedSeed(), { askChild: true })).ok, true, "l'enfant n'est pas réinterrogé");
  assert.match(promptsWith(calls, "Pour chaque problème de règle du jeu listé").at(-1)!, /<decisions_de_l_enfant>[\s\S]*"reponse":"On rejoue"/);
});

test("décisions : une case rouverte à la porte 1 puis confirmée telle quelle rend sa décision valide", async () => {
  const { workshop } = await decided({ ...TIE, slots: ["turn"] }, "On rejoue", [
    ...childTurn([{ slot: "turn", value: "Ok.", status: "confirmed" }]),
    ...childTurn([{ slot: "examples", value: "un autre exemple", status: "confirmed" }]),
  ]);
  workshop.reopenSlotsFor("rules");
  assert.deepEqual(answers(workshop), [["On rejoue", true]]);
  await workshop.message("on garde");
  await workshop.message("je change un exemple");
  assert.deepEqual(answers(workshop), [["On rejoue", false]]);
});
