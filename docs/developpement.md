# Développement

## Commandes

```sh
npm install
npm run typecheck    # vérification des types (TypeScript strict)
npm test             # tests (node:test)
npm run check        # les deux
npm run juego -- …   # ligne de commande
npm start            # interface sur http://127.0.0.1:4317
```

## Conventions

- Identifiants de code en anglais, textes, documentation et messages en français (comme l'architecture des jeux).
- Toute exécution de processus passe par `CommandRunner` ; tout accès réseau LLM par `LlmClient` (fonction `fetch` injectable).
- Toute réponse de LLM structurée est validée par un schéma `zod` (`chatJson`), avec renvoi de l'erreur au modèle.
- Aucun LLM ne déclenche de transition : les transitions passent par `Factory.applyEvent`.
- Toute production destinée à l'enfant ou au jeu passe par le Gardien.

## Tests

| Fichier | Couvre |
|---|---|
| `factoryState.test.ts` | Machine à états |
| `staticChecks.test.ts`, `coverage.test.ts` | Contrôles statiques et couverture |
| `guardian.test.ts` | Lexique, données personnelles, échec fermé |
| `llmClient.test.ts` | Routage par niveau, JSON validé, budget |
| `designTokens.test.ts` | Contraste, thème généré |
| `opencode.test.ts`, `verifier.test.ts` | Configuration de l'agent, flux NDJSON, critères de vérification |
| `fabrication.test.ts` | Phase 5 de bout en bout avec un faux `sbx` : initialisation, fusion, verrouillage, agent qui triche, escalade, hooks git |
| `workshops.test.ts` | Phases 1 à 4 et 6 avec un faux LLM |
| `server.test.ts` | Protection Host, jeton, API |

`test/helpers/fakeSandbox.ts` simule `sbx` en reproduisant le mode clone (un clone par sandbox, un remote `sandbox-<nom>`) et délègue git au vrai binaire. `test/helpers/fakeLlm.ts` fournit un client LLM aux réponses scriptées.

## Ajouter un agent de code

Implémentez l'interface `CodingAgent` (`src/agent/opencode.ts`) : `prepare` écrit la configuration, les consignes et les entrants dans la sandbox ; `run` lance une tâche et émet des `AgentEvent`. Branchez-le dans `Factory.fabricate`. Le reste de la chaîne (quarantaine, contrôles, vérification) est indépendant de l'agent.

## Modifier le gabarit Flutter

Le gabarit est dans `template/flutter/`. Après toute modification de `pubspec.yaml`, lancez `./scripts/sync-kit.sh` et reconstruisez le kit : le cache pub hors ligne doit contenir exactement les paquets déclarés. Les fichiers listés dans `LOCKED_TEMPLATE_FILES` (`src/template/initializer.ts`) sont verrouillés dans chaque projet.
