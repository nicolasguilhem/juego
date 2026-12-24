# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Projet

Juego transforme l'idée d'un enfant de 10 à 12 ans en jeu Flutter 2D hors ligne, en six stations (idée, validation, style, validation, fabrication, test et amélioration). Stack : TypeScript strict sur Node.js 24, `zod` pour la validation, `tsx` pour l'exécution, `node:test` pour les tests. Pas de framework. Les textes destinés à l'enfant, la documentation et les messages sont en français ; les identifiants de code sont en anglais.

## Commandes

```sh
npm install
npm run typecheck                                              # tsc strict
npm test                                                       # tous les tests (node:test)
npm run check                                                  # typecheck + tests
node --import tsx --test test/<fichier>.test.ts                # un seul fichier
node --import tsx --test --test-name-pattern "<motif>" test/<fichier>.test.ts   # un seul test
npm run juego -- diagnostic                                    # CLI (sous-commandes dans src/cli.ts)
npm start                                                      # interface sur http://127.0.0.1:4317
./scripts/sync-kit.sh                                          # après toute modification de template/flutter/pubspec.yaml, puis reconstruire le kit sbx
```

Configuration utilisateur : `~/.juego/config.json` (modèle `config.example.json`). Chaque fournisseur LLM déclare dans la config le nom de la variable d'environnement qui porte sa clé (`apiKeyEnv`, ex. `JUEGO_CLE_PRINCIPAL`). Sous-commandes de la CLI : `diagnostic`, `installer`, `projets`, `creer`, `fabriquer`, `jouer`, `retours`, `reprendre`, `exporter`, `interface`.

## Architecture

**Principe directeur** : un orchestrateur déterministe pilote une machine à états ; les LLM sont des ouvriers à rôle étroit. Aucun LLM ne déclenche une transition. Les transitions passent exclusivement par `Factory.applyEvent` (`src/factory.ts`), qui s'appuie sur la table de `src/domain/factoryState.ts`. Un événement refusé dans la phase courante ne modifie pas l'état. L'état est persisté dans `projet.json` après chaque transition.

**Point d'entrée unique** : `src/factory.ts` est utilisé à la fois par la CLI (`src/cli.ts`) et par le serveur local (`src/server/`). Toute nouvelle fonctionnalité doit passer par lui.

**Application navigateur** : `src/server/server.ts` sert `page.html` (onglets enfant et parent) et peut démarrer sans `Factory` tant que `~/.juego/config.json` n'existe pas. Les routes `/api/parent/*` exigent le jeton de page et une session parent (`src/server/parentAuth.ts`, code haché scrypt, sessions en mémoire) ; `adultPresent` n'est honoré que pour une session parent valide. Tests : `test/espaceParent.test.ts`.

**Phases et ateliers** : les phases 1 à 4 et 6 sont dans `src/workshops/` (entretiens, rédaction de spec, maquettes, retours). La phase 5 (fabrication) est dans `src/pipeline/`.

**Phase 5, fabrication** : l'agent de code OpenCode (`src/agent/opencode.ts`) travaille dans une sandbox Docker (`sbx`, pilotée par `src/sandbox/`) en mode clone. L'orchestrateur récupère les commits dans une branche de quarantaine, puis enchaîne les contrôles statiques (`src/checks/`), le Gardien (`src/guardrails/`), la vérification dans une seconde sandbox sans LLM, la fusion en avance rapide, le verrouillage des fichiers et l'étiquette git. Une étape échouée est renvoyée à l'agent ; une étape `standard` passe en `frontier` après un échec ; après `maxAttemptsPerStep` échecs, le projet passe en `needsAdult`. Le plan suit la section 14 de l'architecture des jeux : l'étape 1 est fournie par le gabarit sans LLM, l'étape 2 est découpée en 2a (tests du noyau, relus puis verrouillés) et 2b (implémentation qui doit faire passer ces tests).

**Emballage** : `Factory.requestExport` (enfant) puis `Factory.exportGame` (adulte) construisent l'archive d'une version validée (`src/pipeline/exporter.ts`, sur la machine uniquement : les sources du jeu ne partent sur aucun service distant), sans transition d'état. Tests : `test/export.test.ts`.

**Modèles** : trois niveaux, `light` (entretiens, carte d'identité), `standard` (spec, design, gardien), `frontier` (agent de code, contrôle de conformité). Chaque niveau pointe vers un couple fournisseur/modèle, et un rôle peut changer de niveau via `llm.roleOverrides`. Le client (`src/llm/`) est compatible API OpenAI.

**Données d'un projet** (`<projectsDir>/<projet>/`) : `projet.json` (phase, verrous, builds), `entrants/` (dépôt git de la spec et du design, avec historique), `conversations/`, `retours/`, `source/` (dépôt git du jeu Flutter), `builds/vN/`, `journal/evenements.jsonl`.

**Gabarit** : `template/flutter/` est le projet de jeu de départ. Les fichiers listés dans `LOCKED_TEMPLATE_FILES` (`src/template/initializer.ts`) sont verrouillés dans chaque projet.

Documentation détaillée : `docs/architecture.md`, `docs/securite-et-garde-fous.md`, `docs/limites-et-points-a-valider.md`.

## Conventions

- Tout processus externe passe par l'interface `CommandRunner` (`src/process/`) ; tout appel réseau LLM passe par `LlmClient` (fetch injectable).
- Toute réponse LLM structurée est validée par un schéma `zod` via `chatJson`, avec renvoi de l'erreur au modèle.
- Tout texte destiné à l'enfant ou inscrit dans le jeu passe par le Gardien.
- Les messages d'avancement de la fabrication sont des gabarits de phrases (`src/progress/events.ts`), sans LLM.

## Tests

La suite n'a besoin ni de Docker, ni de Flutter, ni d'un vrai LLM. `test/helpers/fakeSandbox.ts` simule `sbx` (un clone par sandbox, remote `sandbox-<nom>`) en déléguant git au vrai binaire. `test/helpers/fakeLlm.ts` fournit un client aux réponses scriptées. Pour une modification de la fabrication, `test/fabrication.test.ts` est le test de bout en bout de référence.
