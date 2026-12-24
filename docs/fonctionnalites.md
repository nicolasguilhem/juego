# Fonctionnalités

## Phase 1 — Mon idée

L'Interviewer remplit avec l'enfant une fiche de dix cases dérivées de la section 15 de l'architecture : idée, but, déroulement d'un tour, victoire, défaite, façons de jouer, niveaux, secret éventuel, plateau, exemples. Il pose une question à la fois et propose des réponses à toucher. La fiche est visible en direct dans le panneau « Mon jeu » ; une case confirmée par l'enfant est cochée.

Quand une idée sort du périmètre (temps réel, 3D, en ligne, images, sons, indices, argent), l'Interviewer n'oppose pas un simple refus : il propose une alternative proche issue d'un catalogue écrit à la main (course au dé au lieu d'une course en temps réel, deux joueurs sur le même appareil au lieu du jeu en ligne…). Les demandes différées sont gardées de côté pour plus tard.

Quand toutes les cases obligatoires sont confirmées, « Vérifier et sauvegarder la fiche du jeu » (idée) ou « Vérifier et sauvegarder le style » (style), grisé tant que la fiche est incomplète, lance la rédaction. Ce passage est décidé par le code, pas par le LLM.

## Rédaction contrôlée de la spécification

Le Rédacteur écrit la spécification au format de l'exemple Mastermind. Elle doit franchir quatre contrôles, et chaque refus est renvoyé au Rédacteur (trois tentatives) :

1. Le linter déterministe : sections obligatoires, absence de code et de détail technique (blocs de code, chemins, types, signatures), tableau de transitions avec `quit`, tableau de cas de test, au moins deux niveaux, aucune décision ouverte, aucun terme interdit (en ligne, images, sons, indices, achats, temps réel), couleurs de la seule palette Okabe-Ito.
2. Le recalcul indépendant de chaque exemple par un autre rôle (et un autre modèle).
3. Le Contrôleur de conformité face à l'architecture.
4. Le Gardien.

La spécification est versionnée dans `entrants/` (historique et git).

## Phase 2 — Porte de validation de l'idée

L'enfant voit la carte d'identité de son jeu : titre, but, comment on joue, victoire, défaite, niveaux, et deux ou trois exemples sous forme de devinette (« si je fais ceci, qu'est-ce qui se passe ? ») qu'il touche pour découvrir la réponse. Avant sa décision, juego l'invite à appeler un adulte ; la présence ou l'absence de l'adulte est consignée.

En cas de refus, l'enfant choisit ce qui ne va pas (les règles, la façon de gagner, les niveaux, le nombre de joueurs, l'écran, autre chose). Les cases correspondantes de la fiche sont rouvertes et l'entretien reprend sur ce point.

## Phase 3 — Mon style

Le Designer remplit la fiche de style : nom du jeu, ambiance, couleur principale, forme des boutons, animations, icône. Les choix sont fermés : six couleurs d'interface dont le contraste est garanti dans les thèmes clair et sombre, trois formes de boutons, deux styles d'animation. Les couleurs des pièces du jeu restent celles de la palette accessible, une forme par couleur.

Les jetons de design sont calculés par le code à partir des choix ; le Designer rédige seulement `design.md` (ambiance, identité, mise en page du plateau), relu par le Gardien.

## Phase 4 — Porte de validation du style

Les maquettes (menu, écran de jeu, résultat) sont rendues de façon déterministe à partir des jetons, avec bascule clair et sombre. Même mécanique de porte qu'en phase 2, avec ses propres motifs de refus.

## Phase 5 — Fabrication

Voir [l'architecture](architecture.md#flux-de-fabrication-phase-5). Côté enfant, le tapis roulant montre l'étape en cours ; le fil du chef d'atelier traduit chaque activité de l'agent en phrase simple (« J'écris les règles du jeu », « Je vérifie que ton jeu ne parle jamais à Internet ») ; une barre de progression suit les étapes du plan. Les détails techniques sont cachés derrière « Voir les détails techniques ».

À la fin, le jeu est construit pour l'ordinateur hôte et rangé dans `builds/`.

## Phase 6 — Je teste et j'améliore

Dès que le jeu est prêt, le sondage est affiché. « Jouer à mon jeu » ouvre sa version web dans un nouvel onglet ; les tests ne se font que sur cette version. Si sa construction échoue sur le code du jeu pendant la fabrication, l'agent reçoit l'erreur et corrige (deux fois au plus) avant d'appeler un adulte ; pour un jeu déjà prêt, un adulte voit la cause et relance la préparation depuis l'écran du jeu en mode parental. Le sondage comprend une échelle de smileys et quatre questions (ce que j'ai adoré, ce qui m'a énervé, ce que je voudrais ajouter, ce qui a bugué). L'Analyste trie les retours en corrections, changements de règles, changements visuels et idées impossibles (gardées de côté dans `entrants/idees-plus-tard.md`). Les autres s'ajoutent à « Ma boîte à idées », qui remplace la fiche du jeu à droite et reste visible. L'enfant y coche jusqu'à 3 idées, ou en supprime avec la corbeille ; les idées cochées sont intégrées à la spécification et au design versionnés, puis une itération de fabrication démarre seule, et son avancement reste affiché à la station « Je teste et j'améliore ». Le parcours n'a pas de fin : un jeu reste toujours améliorable. Dans « Mes jeux », la carte d'un jeu qui a une version web propose « Jouer », qui ouvre la dernière version web disponible, même pendant une amélioration ; si elle est plus ancienne que le jeu, la carte indique laquelle s'ouvre. Les versions web se construisent une à la fois, tous jeux confondus.

## Emporter mon jeu

Sur un jeu prêt à tester, l'enfant touche « Emporter mon jeu » : c'est une demande. En mode parental, l'adulte choisit la cible (Linux, Windows, macOS ou Android) et valide. La version validée est alors construite et rangée dans une archive (`tar.gz` pour Linux, `zip` sinon) qui contient seulement le jeu et un manuel `INSTALLATION.txt`. Après le téléchargement, la page affiche la même marche à suivre. Le jeu reste améliorable ; aucune phase ne change. L'archive peut être partagée avec des amis.

| Cible | Construction |
|---|---|
| Système de l'ordinateur de juego | Sur place |
| Android | Sur place, avec le SDK Android |
| Windows depuis WSL2 | Sur place, avec Flutter et Visual Studio installés côté Windows |
| Autres | Indisponible : il faut lancer juego sur ce système |

Tout est construit sur la machine : les sources du jeu ne sont envoyées à aucun service distant.

En cas d'échec, l'adulte voit la raison (outil absent, configuration, réseau, code du jeu), quoi faire et le détail technique ; l'enfant voit seulement « Appelle un adulte ». Chaque étape est un événement `export` du journal.

## Ligne de commande

| Commande | Usage |
|---|---|
| `juego diagnostic` | Vérifie Node, git, Flutter, sbx, les clés, le kit, le gabarit et la chaîne de compilation de l'hôte (clang, CMake, ninja, GTK sous Linux ; Xcode sous macOS) |
| `juego installer` | Confie les clés au proxy de sbx et ouvre le réseau vers les fournisseurs |
| `juego projets` | Liste les projets et leur phase |
| `juego creer --nom … --spec … [--design …]` | Crée un projet à partir d'entrants de référence (phases 1 à 4 sautées et tracées) |
| `juego fabriquer <projet> [--details]` | Lance la phase 5 |
| `juego jouer <projet>` | Lance la dernière version |
| `juego retours <projet> --smiley 1-5 [--aime … --agace … --souhait … --bug …]` | Phase 6 : envoie le sondage après une partie et affiche la boîte à idées (`juego retours <projet>` seul la relit) |
| `juego retours <projet> --choisir p1,p2 [--adulte]` | Valide les améliorations choisies ; relancer ensuite `juego fabriquer` (itération suivante) |
| `juego exporter <projet> --cible linux\|windows\|macos\|android` | Emballe la version validée (réservé à l'adulte) ; `--details` montre le détail d'un échec |
| `juego reprendre <projet>` | Reprise après intervention d'un adulte |
| `juego interface [--port 4317] [--sans-navigateur]` | Application dans le navigateur (enfant et espace parent) ; démarre même sans configuration |

## Application dans le navigateur

Quatre onglets : **Démarrage** (visible tant que le code parent ou la configuration manquent), **Jouer** (le parcours de l'enfant), **Mes jeux** (liste des projets et avancement : stations, étapes validées, versions construites, derniers événements), **Configuration** (réglages, vérification de l'installation, détails techniques, code parent).

L'onglet Configuration, la reprise après blocage, la suppression d'un projet et le rapport technique d'un blocage exigent le code parent. La session parent est en mémoire : elle se verrouille après 10 minutes d'inactivité, au bouton « Verrouiller » ou au redémarrage de juego. Aux portes de validation, « Un adulte est là » demande le code ; sans lui, la présence n'est pas consignée comme réelle dans le journal.
