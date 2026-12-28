# Limites et points à valider

Dernière vérification sur une vraie installation : 16 décembre 2026, `sbx` v0.55.0, Flutter 3.50.3 (Dart 3.14.3), OpenCode v2.5.1, hôte Linux (WSL2). Les points validés sont listés en premier ; ne restent ouverts que ceux qui exigent un vrai fournisseur LLM ou de vrais enfants.

## Validé

### Docker Sandboxes

- Options `sbx create --clone --skills=off --no-progress --kit`, `sbx exec --no-progress`, `sbx version`, `sbx diagnose --format json`, `sbx policy log --format json` : toutes acceptées. `sbx secret set-custom --host --env --value-stdin` existe aussi.
- Remote ajouté au dépôt source : `sandbox-<nom>`. `git fetch sandbox-<nom> HEAD` récupère les commits de l'agent.
- Répertoire de travail de `sbx exec` : la racine du dépôt cloné, au même chemin que sur l'hôte ; le préambule `git rev-parse` de `Sbx.bash` reste inoffensif.
- Portée réseau : la politique globale par défaut de `sbx` est « balanced » (près de 200 hôtes autorisés, dont `registry.npmjs.org` et `api.openai.com`) et **non** « deny-all ». Corrections :
  - la sandbox de vérification est créée avec `--deny-network '**'` (refus local, prioritaire sur toute autorisation globale) : plus aucun accès réseau, vérifié (HTTP 403) ;
  - `juego diagnostic` signale désormais une politique globale qui n'est pas `deny-all` : la sandbox de l'agent peut alors joindre d'autres sites que le fournisseur LLM. Pour un confinement strict : `sbx policy reset` puis `sbx policy init deny-all`, avant `juego installer`.
- Modèle local en HTTP (essai avec sbx 0.57.0) : `host.docker.internal:<port>` est joignable avec la règle `localhost:<port>`. En revanche, le proxy a continué d'envoyer la clé factice, avec `secret.allowPlaintextHTTP=localhost` et après redémarrage du démon. La cause n'est pas connue. juego écrit donc la vraie clé d'un modèle local dans la sandbox de l'agent. À revoir avec une version ultérieure de `sbx` : si le remplacement fonctionne, revenir au secret `set-custom`.
- Secrets : un secret `set-custom` global n'est injecté que sur les requêtes vers son hôte ; la sandbox de vérification ne peut plus joindre ce fournisseur.

### Kit Flutter

- Le kit se construit (`sbx kit validate`) : SDK 3.50.3, `pub get`, `flutter analyze` et `flutter test` à l'amorçage.
- Charges de travail `opencode` et `shell` : glibc 2.41, git 2.47, bash 5.2 présents ; `bash -lc` charge `/etc/profile.d` ; les liens `/usr/local/bin` fonctionnent aussi.
- Défaut corrigé : git refusait `/opt/flutter` (« dubious ownership ») pour l'utilisateur `agent` ; le kit installe désormais `/etc/gitconfig` avec `safe.directory = *`.
- `flutter pub get --offline`, `flutter analyze --no-pub` et `flutter test --no-pub` passent hors ligne sur un projet complet (gabarit + thème généré) : aucun avertissement.

### Gabarit Flutter

- Défaut corrigé : sur Flutter 3.50, `package:flutter/material.dart` est obsolète et `flutter analyze` échouait. Le gabarit et le thème généré importent `package:material_ui/material_ui.dart`, déclaré dans le `pubspec.yaml` (`material_ui: ^1.14.0`) et ajouté aux paquets autorisés des contrôles statiques.
- Compilation avec `flutter_riverpod ^3.0.0` (résolu en 3.5.0) et `flutter_lints ^6.0.0` : OK. La localisation est générée dans `lib/l10n/`.

- `juego diagnostic` contrôle la chaîne de compilation de l'hôte (clang, CMake, ninja, pkg-config, GTK 3 sous Linux ; Xcode sous macOS) ; Windows n'est pas contrôlé.
- La phase « retours » est accessible en CLI (`juego retours`), en plus de l'interface.

### OpenCode

- Configuration utilisateur dans `~/.config/opencode/` et `AGENTS.md` global : emplacements confirmés. L'écriture de juego remplace le `opencode.json` de la sandbox, qui déclarait une passerelle MCP ; la configuration de juego impose `mcp: {}`.
- La configuration générée (schéma V1 `provider`/`npm`/`options`) est lue par OpenCode 2.5.1, qui la migre en V2 : modèles, permissions et clé `{env:…}` repris, `opencode models` liste les modèles.
- Options `run --format json --auto -m` confirmées ; types d'événements `step_start`, `text`, `tool_use`, `step_finish`, `error` conformes à `parseOpencodeLine`.

### Essai réel de bout en bout (Mastermind, fournisseur Azure OpenAI)

- Chaîne complète validée avec `gpt-5.4-nano` (léger), `gpt-5.6-luna` (standard) et `gpt-5.6-terra` (frontier) : `installer`, `creer`, `fabriquer`. Les 8 étapes sont passées, fusionnées et verrouillées ; couverture de `lib/core` à 100 %, `flutter analyze` propre, vérification en sandbox sans réseau.
- OpenCode : le connecteur `@ai-sdk/openai-compatible` s'installe au premier lancement (registre npm ouvert), l'agent lit les entrants, les événements `--format json` alimentent bien l'avancement. Ses requêtes vers `models.opencode.ai` (catalogue de modèles, refusées) et `169.254.169.254` (métadonnées cloud) sont bloquées et consignées sans conséquence.
- Défauts trouvés par cet essai et corrigés :
  - le shell de l'agent n'est pas un shell de connexion : `PUB_CACHE` était vide et `pub get --offline` échouait ; `/usr/local/bin/flutter` et `dart` sont désormais des scripts qui le définissent ;
  - un fichier de `lib/core` ne contenant que des `enum` n'apparaît pas dans lcov et était jugé « jamais chargé » malgré 100 % : ignoré s'il n'a pas de code exécutable ;
  - le retour du Gardien à l'agent est maintenant explicite (reformuler les textes, retirer tout prénom, y compris dans le titre) ; la cause technique d'une indisponibilité du Gardien figure dans le message de pause ;
  - `juego diagnostic` ne traite plus un contrôle `skip` ou une nouvelle version de `sbx` comme une panne.
- Assemblage hôte et lancement validés (Linux, WSL2 avec WSLg) : `flutter build linux` puis `juego jouer`. Les avertissements Mesa/EGL (pas de GPU) sont sans effet : rendu logiciel, jeu fluide.
- Boucle d'amélioration validée : retours de l'enfant → sondage → propositions de l'Analyste → choix → itération 2 (plan delta : tests puis implémentation) → version 2 assemblée. Les 5 corrections demandées (écrans noirs, réglages ignorés, tentatives masquées en cas de défaite, interface trop petite) ont été confirmées en jouant.
- Défauts corrigés grâce à cette boucle : l'assemblage hôte modifiait des fichiers verrouillés de `source/` (il se fait maintenant dans un clone temporaire) ; la CLI `fabriquer` ignorait les changements choisis (`Factory.fabricate` les lit désormais).
- Constats : le Gardien a été indisponible une fois (relance sans autre changement) ; les étapes 2b, 7 et 8 ont demandé 2 à 3 essais.

## Encore ouvert

- Emballage : Android et Linux construits sur une vraie machine (WSL2), mais non essayés sur un appareil ; Windows (via WSL2) et macOS ne sont couverts que par des tests simulés. Les systèmes que la machine ne sait pas construire sont indisponibles : la construction par GitHub Actions est écartée pour le moment, pour que les sources restent sur la machine.
- Qualité des entretiens selon les modèles choisis (phases 1 à 4, non exercées ici : `creer` part de la spécification de référence) : les prompts sont dans `src/workshops/` et méritent d'être ajustés avec de vrais enfants.
- Le recalcul des exemples par un second rôle réduit les erreurs, sans les éliminer : la validation des exemples par l'enfant à la porte 1 reste importante.
- Le code parent protège contre un enfant curieux, pas contre un adulte malveillant sur la même machine : il n'y a pas de récupération en cas d'oubli (supprimer `~/.juego/parent.json` le réinitialise, avec accès au disque).
- Pas d'application de bureau ni de paquet d'installation : juego se pilote dans le navigateur, lancé depuis le dépôt (lanceurs double-clic dans `lanceurs/`, non testés sur Windows ni macOS).
- La page n'a été exercée automatiquement que dans jsdom (parcours de premier lancement, configuration, vérification, création de projet) ; un essai à la main dans un vrai navigateur reste à faire.
- Les questions de clarification de la spécification (incohérences levées avec l'enfant) sont couvertes par des tests à LLM scripté ; leur formulation pour un enfant de 10 ans reste à valider avec de vrais enfants.
- Une question de clarification déjà tranchée n'est écartée par le code que si elle est identique (casse et espaces mis à part) ; si elle est reformulée, seule la consigne donnée au Contrôleur de conformité évite de la reposer.
- Si l'entretien reformule une case confirmée avec d'autres mots, le code ne peut pas savoir que la règle est la même : la décision liée passe « à revoir ». La priorité entre deux décisions contradictoires et celle du périmètre reposent sur les consignes données aux modèles.

### Projets sous `/root` : `sbx create` échoue (« failed to run sandbox container »)

- En mode clone, `sbx` recrée dans la VM le chemin du dépôt de l'hôte. L'utilisateur de la VM n'est pas root : `/root/...` n'y est pas inscriptible (`fatal: could not create leading directories … Permission denied`, visible seulement dans le journal du démon `~/.local/state/sandboxes/sandboxes/sandboxd/daemon.log`).
- L'avertissement « no OpenAI credentials » est sans rapport : les clés passent par les secrets personnalisés.
- Remède : un `projectsDir` hors de `/root` (par exemple `/srv/juego/projets`). Vérifié le 22 décembre 2026 (`sbx` v0.57.0) : juego peut rester lancé en root, la création de la sandbox réussit. La fabrication est refusée d'emblée dans ce cas (projet en `needsAdult`, explication pour l'adulte), `juego diagnostic` le signale aussi (`projets-hors-root`), et l'erreur de création inclut la cause relevée dans le journal du démon.
- Les erreurs d'infrastructure (échec d'un processus `sbx`, `git`…) sont rejouées automatiquement (`pipeline.maxInfraRetries`, 3 par défaut, délai initial `pipeline.infraRetryDelayMs` doublé à chaque fois) sans consommer de tentative ; au-delà, le projet passe en `needsAdult` avec l'erreur complète. Exception : une fusion refusée dans le dépôt du jeu arrête aussitôt la fabrication, et un dépôt modifié en dehors de juego (fichiers suivis modifiés, ou fichiers ajoutés sous `lib/` et `test/`) est signalé avant de lancer l'agent ; un verrou git momentané pendant la fusion est attendu (les droits des fichiers sont ignorés, `core.filemode=false`).

### Journal de fabrication

- `journal/evenements.jsonl` contient, pendant une fabrication : `fabricationStarted`/`Finished`/`Error`, chaque message de progression (`progress`, avec détails techniques) et chaque processus lancé (`process` : commande, arguments tronqués, code, durée, fin des sorties en cas d'échec ; jamais l'entrée standard). L'écran rejoue ce fil au rechargement (`/api/projets/<slug>/avancement`, champ `feed`) ; les détails techniques restent réservés à la session parent. Pas de rotation pour le moment.
