#!/usr/bin/env node
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { defaultConfigPath, loadConfig } from "./config.ts";
import { DEFAULT_ARCHITECTURE_PATH, Factory } from "./factory.ts";
import { guideText } from "./pipeline/exportTargets.ts";
import { NodeCommandRunner } from "./process/runner.ts";
import type { ProgressEvent } from "./progress/events.ts";
import { openBrowser } from "./server/openBrowser.ts";
import { lanAddresses, startServer } from "./server/server.ts";
import { ParentAuth } from "./server/parentAuth.ts";

const HELP = `Juego — commandes

  juego diagnostic                         Vérifie l'installation (adulte)
  juego installer                          Confie les clés au proxy sbx et ouvre le réseau du fournisseur (adulte)
  juego projets                            Liste les projets
  juego creer --nom <nom> --spec <fichier> [--architecture <fichier>] [--design <jetons.json>]
                                           Crée un projet à partir d'entrants de référence
  juego fabriquer <projet> [--details]     Lance la fabrication (phase 5)
  juego jouer <projet>                     Lance la dernière version du jeu
  juego retours <projet> [--smiley 1-5 --aime <t> --agace <t> --souhait <t> --bug <t>]
                                           Envoie le sondage après une partie et affiche les propositions
  juego retours <projet> --choisir p1,p2 [--adulte]
                                           Valide les améliorations choisies (puis : juego fabriquer)
  juego exporter <projet> --cible <linux|windows|macos|android>
                                           Emballe le jeu pour le partager (adulte)
  juego reprendre <projet>                 Reprise après intervention d'un adulte
  juego interface [--port 4317] [--reseau] [--sans-navigateur]
                                           Lance l'application dans le navigateur (enfant et espace parent)

Configuration : ~/.juego/config.json (ou variable JUEGO_CONFIG).`;

function printProgress(details: boolean) {
  return (event: ProgressEvent) => {
    switch (event.type) {
      case "stepStarted":
        console.log(`\n[${event.index}/${event.total}] ${event.kidLabel}`);
        break;
      case "attempt":
        if (event.attempt > 1) console.log(`  … essai ${event.attempt} sur ${event.maxAttempts}`);
        break;
      case "agentActivity":
        console.log(`  • ${event.kidMessage}${details && event.technical ? `   (${event.technical})` : ""}`);
        break;
      case "checking":
        console.log(`  ✓ ${event.kidMessage}…`);
        break;
      case "checkResult":
        console.log(`  ${event.ok ? "★" : "↻"} ${event.kidMessage}`);
        if (details && !event.ok) for (const line of event.details) console.log(`      ${line}`);
        break;
      case "needsAdult":
        console.log(`\n⚠ ${event.kidMessage}`);
        if (details) console.log(event.report);
        break;
      case "building":
      case "clarification":
      case "info":
        console.log(`\n${event.kidMessage}…`);
        break;
      case "buildReady":
        console.log(`\nTon jeu est prêt ! (${event.path})`);
        break;
      default:
        break;
    }
  };
}

function printProposals(proposals: Array<{ id: string; kind: string; kidText: string; inProgress?: boolean }>): void {
  if (proposals.length === 0) {
    console.log("La boîte à idées est vide. Envoie d'abord le sondage (--smiley, --aime, --agace, --souhait, --bug).");
    return;
  }
  for (const p of proposals) console.log(`${p.id.padEnd(4)} [${p.kind}] ${p.kidText}${p.inProgress ? " (en cours)" : ""}`);
  console.log("\nChoisis (3 au maximum) avec : juego retours <projet> --choisir p1,p2 [--adulte]");
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      nom: { type: "string" },
      spec: { type: "string" },
      architecture: { type: "string" },
      design: { type: "string" },
      details: { type: "boolean", default: false },
      smiley: { type: "string" },
      aime: { type: "string" },
      agace: { type: "string" },
      souhait: { type: "string" },
      bug: { type: "string" },
      choisir: { type: "string" },
      cible: { type: "string" },
      adulte: { type: "boolean", default: false },
      port: { type: "string", default: "4317" },
      reseau: { type: "boolean", default: false },
      "sans-navigateur": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const [command, target] = positionals;
  if (!command || values.help) {
    console.log(HELP);
    return 0;
  }

  const runner = new NodeCommandRunner();
  if (command === "interface") {
    // Sans configuration, l'application démarre quand même : le parent la crée dans l'onglet Configuration.
    // Une configuration illisible ne bloque pas le démarrage : le parent la répare dans l'application.
    let factory: Factory | null = null;
    let configError: string | undefined;
    if (existsSync(defaultConfigPath())) {
      try {
        factory = new Factory(loadConfig(), runner);
      } catch (error) {
        configError = (error as Error).message;
      }
    }
    const port = Number(values.port);
    const auth = new ParentAuth();
    await startServer(factory, port, { auth, lan: values.reseau });
    const address = `http://127.0.0.1:${port}`;
    console.log(`Juego est ouvert sur ${address}${factory ? "" : " (première configuration à faire dans l'application)"}`);
    if (values.reseau) for (const ip of lanAddresses()) console.log(`Sur le réseau local : http://${ip}:${port}`);
    if (configError) console.log(`La configuration est illisible : ${configError}\nCorrige-la dans l'onglet Configuration.`);
    if (!auth.isSet()) console.log(`Code d'installation pour choisir le code parent : ${auth.setupToken}`);
    if (!values["sans-navigateur"] && !(await openBrowser(runner, address))) console.log("Ouvre cette adresse dans ton navigateur.");
    return await new Promise<number>(() => undefined);
  }

  const factory = new Factory(loadConfig(), runner);

  switch (command) {
    case "diagnostic": {
      const checks = await factory.doctor();
      for (const c of checks) console.log(`${c.ok ? "OK " : "KO "} ${c.id.padEnd(22)} ${c.message}`);
      return checks.every((c) => c.ok) ? 0 : 1;
    }
    case "installer": {
      for (const line of await factory.installSandboxAccess()) console.log(`OK  ${line}`);
      return 0;
    }
    case "projets": {
      for (const slug of factory.store.list()) {
        const meta = factory.store.open(slug).readMeta();
        console.log(`${slug.padEnd(30)} ${meta.state.phase} (itération ${meta.state.iteration})`);
      }
      return 0;
    }
    case "creer": {
      if (!values.nom || !values.spec) throw new Error("--nom et --spec sont obligatoires.");
      const project = await factory.createFromReferenceInputs({
        name: values.nom,
        specificationPath: resolve(values.spec),
        architecturePath: values.architecture ? resolve(values.architecture) : DEFAULT_ARCHITECTURE_PATH,
        designTokensPath: values.design ? resolve(values.design) : undefined,
      });
      console.log(`Projet créé : ${project.root}`);
      return 0;
    }
    case "fabriquer": {
      if (!target) throw new Error("Indique le projet à fabriquer.");
      factory.bus.onProgress(printProgress(values.details));
      const result = await factory.fabricate(target);
      if (result.status === "ready") {
        return 0;
      }
      if (result.status === "clarification") console.log("Réponds dans l'application (juego interface), puis relance « juego fabriquer ».");
      if (result.status === "paused") console.log(`\nPause : ${result.reason}`);
      // La ligne de commande est tenue par un adulte : avec --details, le rapport est déjà affiché.
      if (result.status === "needsAdult" && !values.details) console.log(`\n${result.report}`);
      return 2;
    }
    case "jouer": {
      if (!target) throw new Error("Indique le projet.");
      const result = await factory.play(target);
      console.log(result.crashed ? "Le jeu s'est arrêté avec une erreur (notée pour les retours)." : "Partie terminée.");
      return 0;
    }
    case "retours": {
      if (!target) throw new Error("Indique le projet.");
      if (values.choisir) {
        const ids = values.choisir.split(",").map((id) => id.trim()).filter(Boolean);
        const applied = await factory.feedbackChoose(target, ids, values.adulte);
        if (!applied.ok) {
          for (const issue of applied.issues) console.log(`KO  ${issue}`);
          return 1;
        }
        for (const change of applied.changes) console.log(`OK  ${change}`);
        console.log("\nChangements enregistrés. Lance « juego fabriquer » pour les intégrer.");
        return 0;
      }
      if (values.smiley !== undefined) {
        const result = await factory.feedbackSubmit(target, {
          smiley: Number(values.smiley),
          loved: values.aime ?? "",
          annoyed: values.agace ?? "",
          wish: values.souhait ?? "",
          bug: values.bug ?? "",
        });
        if (result.kidMessage && result.proposals.length === 0) {
          console.log(result.kidMessage);
          return 1;
        }
        printProposals(factory.feedbackProposals(target));
        for (const idea of result.ideasForLater) console.log(`Gardé pour plus tard : ${idea}`);
        return 0;
      }
      printProposals(factory.feedbackProposals(target));
      return 0;
    }
    case "exporter": {
      if (!target || !values.cible) throw new Error("Indique le projet et --cible (linux, windows, macos ou android).");
      const result = await factory.exportGame(target, values.cible);
      if (result.status !== "ready") {
        const { message, advice, technical } = result.failure!;
        console.log(`KO  ${message}\n    ${advice}`);
        if (values.details && technical) console.log(technical);
        return 2;
      }
      const { path, guide } = factory.exportDownload(target, values.cible);
      console.log(`Archive : ${path}\n\n${guideText(guide)}`);
      return 0;
    }
    case "reprendre": {
      if (!target) throw new Error("Indique le projet.");
      factory.resumeAfterAdult(target);
      console.log("Reprise enregistrée. Relance « juego fabriquer ».");
      return 0;
    }
    default:
      console.log(HELP);
      return 1;
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: Error) => {
    console.error(`Erreur : ${error.message}`);
    process.exit(1);
  },
);
