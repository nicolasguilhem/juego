# Fonctionnalités

## Phase 1 — Mon idée

L'Interviewer remplit avec l'enfant une fiche de dix cases dérivées de la section 15 de l'architecture : idée, but, déroulement d'un tour, victoire, défaite, façons de jouer, niveaux, secret éventuel, plateau, exemples. Il pose une question à la fois et propose des réponses à toucher. La fiche est visible en direct dans le panneau « Mon jeu » ; une case confirmée par l'enfant est cochée.

Quand une idée sort du périmètre (temps réel, 3D, en ligne, images, sons, indices, argent), l'Interviewer n'oppose pas un simple refus : il propose une alternative proche issue d'un catalogue écrit à la main (course au dé au lieu d'une course en temps réel, deux joueurs sur le même appareil au lieu du jeu en ligne…). Les demandes différées sont rangées dans la boîte à idées pour plus tard.

Quand toutes les cases obligatoires sont confirmées, « J'ai fini, montre-moi ! » lance la rédaction. Ce passage est décidé par le code, pas par le LLM.

## Rédaction contrôlée de la spécification

Le Rédacteur écrit la spécification au format de l'exemple Mastermind. Elle doit franchir quatre contrôles, et chaque refus est renvoyé au Rédacteur (trois tentatives) :

1. Le linter déterministe : sections obligatoires, tableau de transitions avec `quit`, tableau de cas de test, au moins deux niveaux, aucune décision ouverte, aucun terme interdit (en ligne, images, sons, indices, achats, temps réel), couleurs de la seule palette Okabe-Ito.
2. Le recalcul indépendant de chaque exemple par un autre rôle (et un autre modèle).
3. Le Contrôleur de conformité face à l'architecture.
4. Le Gardien.

La spécification est versionnée dans `entrants/` (historique et git).

## Phase 2 — Porte de validation de l'idée

L'enfant voit la carte d'identité de son jeu : titre, but, comment on joue, victoire, défaite, niveaux, et deux ou trois exemples sous forme de devinette (« si je fais ceci, qu'est-ce qui se passe ? ») qu'il touche pour découvrir la réponse. Avant sa décision, l'usine l'invite à appeler un adulte ; la présence ou l'absence de l'adulte est consignée.

En cas de refus, l'enfant choisit ce qui ne va pas (les règles, la façon de gagner, les niveaux, le nombre de joueurs, l'écran, autre chose). Les cases correspondantes de la fiche sont rouvertes et l'entretien reprend sur ce point.

## Phase 3 — Mon style

Le Designer remplit la fiche de style : nom du jeu, ambiance, couleur principale, forme des boutons, animations, icône, mascotte facultative. Les choix sont fermés : six couleurs d'interface dont le contraste est garanti dans les thèmes clair et sombre, trois formes de boutons, deux styles d'animation. Les couleurs des pièces du jeu restent celles de la palette accessible, une forme par couleur.

Les jetons de design sont calculés par le code à partir des choix ; le Designer rédige seulement `design.md` (ambiance, identité, mise en page du plateau), relu par le Gardien.

## Phase 4 — Porte de validation du style

Les maquettes (menu, écran de jeu, résultat) sont rendues de façon déterministe à partir des jetons, avec bascule clair et sombre. Même mécanique de porte qu'en phase 2, avec ses propres motifs de refus.

## Phase 5 — Fabrication

Voir [l'architecture](architecture.md#flux-de-fabrication-phase-5). Côté enfant, le tapis roulant montre l'étape en cours ; le fil du chef d'atelier traduit chaque activité de l'agent en phrase simple (« J'écris les règles du jeu », « Je vérifie que ton jeu ne parle jamais à Internet ») ; une barre de progression suit les étapes du plan. Les détails techniques sont cachés derrière « Voir les détails techniques ».

À la fin, le jeu est construit pour l'ordinateur hôte et rangé dans `builds/`.

## Phase 6 — Je teste et j'améliore

« Jouer à mon jeu » lance l'exécutable ; l'usine attend sa fermeture et garde la trace d'un éventuel plantage. Le sondage comprend une échelle de smileys et quatre questions (ce que j'ai adoré, ce qui m'a énervé, ce que je voudrais ajouter, ce qui a bugué). L'Analyste trie les retours en corrections, changements de règles, changements visuels et idées impossibles (rangées dans la boîte à idées). L'enfant coche les propositions qu'il veut ; elles sont intégrées à la spécification et au design versionnés, puis une itération de fabrication commence. « Mon jeu est fini ! » clôt le projet.

## Ligne de commande

| Commande | Usage |
|---|---|
| `usine diagnostic` | Vérifie Node, git, Flutter, sbx, les clés, le kit, le gabarit et la chaîne de compilation de l'hôte (clang, CMake, ninja, GTK sous Linux ; Xcode sous macOS) |
| `usine installer` | Confie les clés au proxy de sbx et ouvre le réseau vers les fournisseurs |
| `usine projets` | Liste les projets et leur phase |
| `usine creer --nom … --spec … [--design …]` | Crée un projet à partir d'entrants de référence (phases 1 à 4 sautées et tracées) |
| `usine fabriquer <projet> [--details]` | Lance la phase 5 |
| `usine jouer <projet>` | Lance la dernière version |
| `usine retours <projet> --smiley 1-5 [--aime … --agace … --souhait … --bug …]` | Phase 6 : envoie le sondage après une partie et affiche les propositions de l'Analyste (`usine retours <projet>` seul les relit) |
| `usine retours <projet> --choisir p1,p2 [--adulte]` | Valide les améliorations choisies ; relancer ensuite `usine fabriquer` (itération suivante) |
| `usine reprendre <projet>` | Reprise après intervention d'un adulte |
| `usine interface [--port 4317]` | Interface dans le navigateur |
