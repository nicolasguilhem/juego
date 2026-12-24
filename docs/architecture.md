# Architecture de juego

## Principe directeur

Juego applique à lui-même la philosophie des jeux qu'il fabrique : un orchestrateur déterministe pilote une machine à états, et les LLM ne sont que des ouvriers spécialisés aux rôles étroits. Tout ce qui peut être vérifié par du code (contraste, dépendances, imports, couverture, verrous) l'est par du code. Aucun LLM ne déclenche un changement de phase : seuls un choix de l'enfant à une porte ou le succès d'un contrôle déterministe font avancer juego.

## Vue d'ensemble

```mermaid
flowchart LR
  subgraph Hôte
    UI[Interface navigateur<br/>127.0.0.1] --> SRV[Serveur local]
    CLI[Ligne de commande] --> F
    SRV --> F[Factory<br/>orchestrateur]
    F --> W[Ateliers<br/>phases 1-4 et 6]
    F --> P[Fabrication<br/>phase 5]
    W --> LLM[Client LLM<br/>OpenAI-compatible]
    W --> G[Gardien]
    P --> C[Contrôles statiques]
    P --> G
    P --> B[Build hôte<br/>flutter build]
    F --> S[(Projets<br/>git + JSON)]
  end
  P --> SA[Sandbox agent<br/>OpenCode + Flutter]
  P --> SV[Sandbox vérification<br/>Flutter, sans LLM]
  SA --> PROV[Fournisseur LLM]
```

La pile technique est TypeScript sur Node.js 22, sans framework : `zod` pour la validation, `node:test` pour les tests, `tsx` pour l'exécution. L'interface est une page HTML servie localement.

## Couches du code

| Dossier | Rôle | Dépend de |
|---|---|---|
| `domain/` | Machine à états de juego, stations | rien |
| `storage/` | Projets sur disque, métadonnées, journal | `domain`, `process` |
| `process/` | Exécution de commandes (injectable), git sécurisé | rien |
| `llm/` | Client compatible OpenAI, routage par niveau, budget | `config` |
| `guardrails/` | Lexique et Gardien | `llm` |
| `checks/` | Contrôles statiques, couverture | `storage` |
| `sandbox/` | Pilote `sbx` | `process` |
| `agent/` | Adaptateur OpenCode | `sandbox`, `config` |
| `template/` | Gabarit Flutter, jetons de design, thème | `checks`, `storage` |
| `pipeline/` | Plan, fabrication, vérification, build | tout ce qui précède |
| `workshops/` | Entretiens, rédaction, maquettes, retours | `llm`, `guardrails`, `storage`, `template` |
| `progress/` | Événements d'avancement et phrases d'enfant | `agent` |
| `factory.ts` | Point d'entrée unique (CLI et serveur) | tout |
| `server/`, `cli.ts` | Interfaces | `factory` |

Toute exécution de processus passe par l'interface `CommandRunner`, ce qui permet de tester la fabrication de bout en bout avec un faux `sbx` (voir `test/helpers/fakeSandbox.ts`).

## Machine à états

```mermaid
stateDiagram-v2
  [*] --> specInterview
  specInterview --> specGate: specReady
  specGate --> designInterview: specApproved
  specGate --> specInterview: specRejected (révision)
  designInterview --> designGate: designReady
  designGate --> implementing: designApproved
  designGate --> designInterview: designRejected (révision)
  implementing --> playtest: buildSucceeded
  implementing --> needsAdult: buildFailed
  needsAdult --> implementing: adultResolved
  implementing --> buildClarification: clarificationNeeded
  buildClarification --> implementing: clarificationsAnswered
  playtest --> feedback: playtestFinished
  feedback --> implementing: changesChosen (itération + 1)
```

Un événement non accepté dans la phase courante est refusé explicitement, sans modifier l'état (`src/domain/factoryState.ts`). L'état est persisté dans `projet.json` après chaque transition : juego reprend exactement où il s'était arrêté.

## Rôles LLM et niveaux de modèles

| Niveau | Rôles |
|---|---|
| `light` | Interviewer, carte d'identité, traduction des retours |
| `standard` | Rédacteur de spec, Designer, Analyste des retours, Gardien, corrections simples de l'agent |
| `frontier` | Agent de code, Contrôleur de conformité, recalcul des exemples |

Chaque niveau pointe vers un couple fournisseur et modèle, et chaque fournisseur peut être différent. Un rôle peut changer de niveau par `llm.roleOverrides`. Les messages d'avancement de la fabrication ne passent par aucun LLM : ils viennent de gabarits de phrases (`src/progress/events.ts`).

**Incohérences de la spécification (phase 1).** Quand le Contrôleur de conformité ou le recalcul des exemples signale une incohérence fonctionnelle accompagnée d'une question, la rédaction s'arrête : le brouillon est gardé (visible de l'adulte), les questions (relues par le Gardien, `brouillons/clarifications.json`) sont posées à l'enfant une à la fois dans la discussion (la situation, ce qui n'est pas clair, puis la demande ; une remarque sans question en reçoit une par un second appel), sans passer au point suivant tant que le courant n'est pas clarifié. Chaque réponse met à jour les cases liées. Quand tout est clarifié, l'enfant est invité à cliquer à nouveau sur « Vérifier et sauvegarder la fiche du jeu » : la rédaction repart alors du brouillon en n'appliquant que ces réponses. Aucun plafond de questions ; au-delà de 10 séries, la rédaction corrige seule. La phase reste `specInterview` : aucune transition nouvelle.

**Historique des décisions.** Chaque clarification tranchée est aussi ajoutée à `brouillons/decisions.json`, qui survit aux séries suivantes, à la réussite de la rédaction et à un refus à la porte 1. Le Rédacteur reçoit toutes les décisions à chaque tentative ; le Contrôleur de conformité reçoit celles qui font foi, pour ne pas reposer une question tranchée et pour signaler une spécification qui contredit une décision (corrigée sans réinterroger l'enfant). Le recalcul des exemples n'en reçoit aucune, pour rester indépendant. Une question identique à une question tranchée est écartée par le code. Chaque décision garde la valeur des cases dont elle dépend (toutes si le Contrôleur n'en précise aucune ; les cases de règles aussi pour le résultat d'un exemple). Quand l'enfant revient sur une de ces cases (refus à la porte 1 avec un motif qui la rouvre, ou nouvelle valeur confirmée pendant l'entretien, hors clarification), la décision passe à `toReview` : simple contexte pour le Rédacteur, la fiche l'emporte. Elle redevient valide si les cases sont confirmées avec leur valeur d'origine (casse, accents et ponctuation mis à part). Si deux décisions valides se contredisent, la plus récente l'emporte ; le périmètre de l'architecture l'emporte sur toute décision. Une question sur un exemple cite son contenu, car sa numérotation peut changer ; si la ligne est introuvable, la réponse corrige le brouillon sans entrer dans l'historique.

## Flux de fabrication (phase 5)

```mermaid
sequenceDiagram
  participant O as Orchestrateur (hôte)
  participant A as Sandbox agent
  participant V as Sandbox vérification
  O->>A: sbx create --clone (dépôt du jeu)
  O->>A: configuration OpenCode + AGENTS.md + entrants
  O->>A: opencode run (étape du plan)
  A-->>O: événements NDJSON (avancement)
  O->>A: commit dans la sandbox
  O->>O: git fetch → branche de quarantaine
  O->>O: contrôles statiques du diff (sans exécution)
  O->>O: Gardien sur les textes du jeu (ARB)
  O->>V: sbx create --clone (révision en quarantaine)
  V-->>O: analyze, test, couverture
  O->>O: relecture des tests contre la spec (si l'étape l'exige)
  O->>O: fusion en avance rapide, verrouillage, étiquette git
  O->>A: sbx rm
```

Le plan suit la section 14 de l'architecture des jeux. L'étape 1 est réalisée sans LLM par le gabarit ; l'étape 2 est découpée en 2a (tests du noyau écrits à partir des exemples, relus puis verrouillés) et 2b (implémentation qui doit faire passer ces tests sans les toucher). Les étapes 3 à 8 suivent. En cas de refus, le retour des contrôles est renvoyé à l'agent ; une étape de niveau `standard` passe au `frontier` après un échec ; après `maxAttemptsPerStep` échecs, juego passe en `needsAdult`.

### Couverture incomplète

Quand seule la couverture de `lib/core` échoue (paquets, analyse, tests, contrôles statiques et Gardien réussis), le travail est gardé dans la branche `couverture/<étape>`. L'essai suivant repart de lui avec la liste des lignes à couvrir, pour ajouter les tests manquants sans réimplémenter l'étape ; il garde le niveau de modèle de l'essai qui a produit ce travail. Ces compléments, limités à `maxCoverageAttempts` (2 par défaut, 0 pour les désactiver), ne consomment pas `maxAttemptsPerStep` et ne comptent pas pour le passage au `frontier`. Un complément refusé pour une autre raison compte dans la limite et n'est pas gardé. Limite atteinte, un échec est compté, la branche est supprimée et l'essai suivant repart de `main`, l'agent étant prévenu que le travail est abandonné. Si le travail gardé ne peut pas être replacé dans la sandbox, l'essai est un essai ordinaire. La branche ne survit pas à l'étape : après un arrêt et une reprise, l'étape repart de `main`.

### Correction point par point des étapes relues

Pour les étapes dont les tests sont relus (2a et tests d'une itération) :

- le dernier travail accepté par les contrôles statiques, le Gardien et la vérification est gardé dans la branche `brouillon/<étape>` ; l'essai suivant et la reprise repartent de lui. `main` et les verrous ne changent qu'après validation complète ;
- chaque point relevé est inscrit dans `brouillons/points-<étape>.json`, ouvert ou corrigé, avec sa dernière formulation ; un point n'est corrigé que si le relecteur le déclare tel (son absence ne suffit pas) ; le relecteur revérifie aussi les points corrigés ;
- un essai qui corrige au moins un point ouvert ne consomme pas le budget `maxAttemptsPerStep`, dans la limite de 8 essais ;
- à l'étape 2a seulement, une règle ambiguë ou contradictoire est demandée à l'enfant comme en phase 1 (phase `buildClarification`, une question à la fois). La spécification est ensuite corrigée et la fabrication reprend, sans nouvelle validation de la fiche. Le relecteur reçoit les décisions déjà prises, qui ne sont pas reposées (10 réponses au plus par étape). Si le Gardien est indisponible, la fabrication se met en pause. Un projet créé à partir d'entrants de référence n'a pas d'enfant à interroger.

Une itération d'amélioration (après les retours de l'enfant) utilise un plan court : mise à jour des tests du noyau, puis implémentation du delta avec toute la suite de tests en non-régression. Quand une règle change, la spécification est réécrite puis contrôlée (forme et recalcul des exemples, avec deux corrections pour chacun ; les défauts de chaque version sont journalisés et la dernière version refusée est gardée dans `retours/`, et l'enfant apprend quelle idée bloque), et les tests verrouillés de `test/core/` sont déverrouillés le temps de la première étape : l'agent met à jour ceux qui sont périmés, la relecture les contrôle tous et les compare à leurs anciennes versions (aucune vérification encore valable ne doit disparaître), puis juego les reverrouille. La première étape peut ne rien modifier si le noyau n'est pas concerné. Sinon ils restent verrouillés ; si la relecture constate qu'un test verrouillé contredit la spécification, la fabrication s'arrête aussitôt et appelle un adulte. L'adulte peut corriger la spécification, ou corriger le test signalé et l'enregistrer avec `git commit` : à la reprise, juego prend sa nouvelle empreinte. La spécification et la fiche de style ne sont modifiées que si toutes les idées choisies ont pu être intégrées. Une idée refusée reste dans la boîte mais n'est plus montrée à l'Analyste, qui peut ainsi la reproposer ; une reformulation identique la remplace. Les idées issues des sondages s'accumulent dans la boîte à idées du projet (`retours/boite-a-idees.json`), d'une version à l'autre. L'enfant en coche au plus 3 par itération, ou en supprime ; les idées choisies sont marquées en cours et quittent la boîte quand la nouvelle version est prête.

## Données d'un projet

```
<projectsDir>/<projet>/
  projet.json                  phase, itération, verrous, builds, déviations
  entrants/                    dépôt git
    architecture-technique.md  copie figée
    specification.md
    fiche-jeu.json, carte-identite.json, fiche-style.json
    design/design.md, design-tokens.json, maquettes/maquettes.html
    idees-plus-tard.md
    historique/                versions précédentes de la spec et du design
  brouillons/                  brouillon refusé, clarifications en cours, décisions de l'enfant (hors git)
  conversations/               historique JSONL de chaque entretien
  retours/                     sondages, boîte à idées, changements choisis
  source/                      dépôt git du jeu Flutter (étiquettes par étape)
  builds/vN/<plateforme>/      exécutables construits
  exports/                     demande, état des emballages et archives par version
  journal/evenements.jsonl     tout ce que juego a fait, horodaté
```

Chaque appel à un LLM (et chaque exécution de l'agent de code) ajoute un événement `llmUsage` au journal : `role`, `tier` (catégorie), `model` (nom du modèle), `provider`, `promptTokens` (entrée), `completionTokens` (sortie), `tokens` (total, utilisé pour le budget) et `durationMs` (temps de réponse). Le coût n'est pas journalisé.

## Décisions structurantes

| Décision | Raison |
|---|---|
| Agent de code externe (OpenCode) plutôt qu'une boucle maison | La boucle « écrire, tester, corriger » est la partie la plus coûteuse à construire ; juego garde le contrôle par ses propres vérifications. |
| OpenCode | Open source, compatible avec tout fournisseur OpenAI, pilotable en non interactif. L'interface `CodingAgent` permet d'ajouter d'autres agents. |
| Docker Sandboxes en mode clone | Isolation par microVM ; l'agent ne touche jamais aux fichiers de l'hôte ; juego récupère des commits. |
| Vérification dans une seconde sandbox | L'agent a les droits sudo dans la sienne et pourrait y altérer l'outillage. |
| Jetons de design calculés sans LLM | Le contraste est garanti par construction ; le thème du jeu est généré depuis les mêmes jetons que les maquettes. |
| Build limité à la machine hôte | Décision de la v1 ; la déviation est inscrite dans `projet.json`, le code de `lib/` reste multiplateforme. |
| Interface dans le navigateur | Simple à distribuer ; l'interface est séparée de l'orchestrateur et pourra passer dans une application de bureau. |
