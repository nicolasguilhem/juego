#!/usr/bin/env node
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "./config.ts";
import { DEFAULT_ARCHITECTURE_PATH, Factory } from "./factory.ts";
import { NodeCommandRunner } from "./process/runner.ts";
import type { ProgressEvent } from "./progress/events.ts";
import { startServer } from "./server/server.ts";

const HELP = `Usine à jeux — commandes

  usine diagnostic                         Vérifie l'installation (adulte)
  usine installer                          Confie les clés au proxy sbx et ouvre le réseau du fournisseur (adulte)
  usine projets                            Liste les projets
  usine creer --nom <nom> --spec <fichier> [--architecture <fichier>] [--design <jetons.json>]
                                           Crée un projet à partir d'entrants de référence
  usine fabriquer <projet> [--details]     Lance la fabrication (phase 5)
  usine jouer <projet>                     Lance la dernière version du jeu
  usine retours <projet> [--smiley 1-5 --aime <t> --agace <t> --souhait <t> --bug <t>]
                                           Envoie le sondage après une partie et affiche les propositions
  usine retours <projet> --choisir p1,p2 [--adulte]
                                           Valide les améliorations choisies (puis : usine fabriquer)
  usine reprendre <projet>                 Reprise après intervention d'un adulte
  usine interface [--port 4317]            Ouvre l'interface de suivi dans le navigateur

Configuration : ~/.usine/config.json (ou variable USINE_CONFIG).`;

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

function printProposals(proposals: Array<{ id: string; kind: string; kidText: string }>): void {
  if (proposals.length === 0) {
    console.log("Aucune proposition. Envoie d'abord le sondage (--smiley, --aime, --agace, --souhait, --bug).");
    return;
  }
  for (const p of proposals) console.log(`${p.id.padEnd(4)} [${p.kind}] ${p.kidText}`);
  console.log("\nChoisis avec : usine retours <projet> --choisir p1,p2 [--adulte]");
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
      adulte: { type: "boolean", default: false },
      port: { type: "string", default: "4317" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const [command, target] = positionals;
  if (!command || values.help) {
    console.log(HELP);
    return 0;
  }

  const factory = new Factory(loadConfig(), new NodeCommandRunner());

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
      if (result.status === "ready") return 0;
      if (result.status === "paused") console.log(`\nPause : ${result.reason}`);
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
        console.log("\nChangements enregistrés. Lance « usine fabriquer » pour les intégrer.");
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
        printProposals(result.proposals);
        for (const idea of result.ideasForLater) console.log(`Boîte à idées : ${idea}`);
        return 0;
      }
      printProposals(factory.feedbackProposals(target));
      return 0;
    }
    case "reprendre": {
      if (!target) throw new Error("Indique le projet.");
      factory.resumeAfterAdult(target);
      console.log("Reprise enregistrée. Relance « usine fabriquer ».");
      return 0;
    }
    case "interface": {
      const port = Number(values.port);
      await startServer(factory, port);
      console.log(`Interface disponible sur http://127.0.0.1:${port}`);
      return await new Promise<number>(() => undefined);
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
