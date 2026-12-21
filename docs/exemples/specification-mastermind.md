# Spécification fonctionnelle — Mastermind

Ce document décrit uniquement ce qui est **propre au Mastermind** : règles, fonctionnalités, données du jeu, états, écrans et tests. Il est **purement fonctionnel** : aucun code, aucun nom de type, de fonction ou de fichier. Toute la partie technique (stack, structure du projet, couches, accessibilité générale, stratégie de tests, conventions) est dans **`architecture-technique.md`**. Le code n'est écrit que plus tard, à la fabrication.

Le texte est en français.

## 1. Règles du jeu

- Un joueur, le *codeur*, choisit une série cachée de billes colorées.
- L'autre joueur, le *devineur*, propose des séries successives, avec un nombre d'essais limité.
- Après chaque proposition, il reçoit un retour :
  - le nombre de billes **bien placées** (bonne couleur, bonne position) ;
  - le nombre de billes **présentes mais mal placées** (bonne couleur, mauvaise position) ;
  - les billes restantes sont **absentes**.
- Le devineur **gagne** s'il trouve la série dans la limite d'essais, sinon il **perd**.

## 2. Modes de jeu

| Mode | Description |
|---|---|
| **Solo** | L'ordinateur génère la série cachée, l'humain devine. |
| **Deux joueurs** | Les deux joueurs partagent le même appareil. L'un saisit la série, puis passe l'appareil à l'autre qui devine. |

Il n'y a pas de jeu sur deux appareils, ni de mode où l'ordinateur devine.

**Décision de conception** : dans les deux modes, le retour est **calculé automatiquement** par l'application. Le codeur n'intervient plus après avoir saisi la série, ce qui supprime les erreurs humaines de notation.

## 3. Modèle de domaine

Les données du jeu, décrites en langage naturel.

- **Couleurs de billes** : orange, bleu ciel, vert, jaune, bleu, vermillon, violet, gris. Seules les premières, selon le nombre de couleurs choisi, sont utilisées. Chaque couleur a sa forme dans la palette accessible.
- **Mode** : solo ou deux joueurs.
- **Réglages d'une partie** :
  - le mode ;
  - la longueur de la série (de 3 à 6, 4 par défaut) ;
  - le nombre de couleurs (de 4 à 8, 6 par défaut) ;
  - le nombre d'essais (de 6 à 15, 10 par défaut) ;
  - les doublons autorisés ou non (autorisés par défaut). Si les doublons sont interdits, il faut au moins autant de couleurs que de places dans la série.
- **Série** : une suite ordonnée de billes. Deux séries sont égales si elles ont les mêmes couleurs aux mêmes places.
- **Retour** : le nombre de billes bien placées et le nombre de billes mal placées. Le nombre d'absentes est le reste. Le retour est gagnant quand toutes les billes sont bien placées.
- **Essai** : une proposition et le retour qu'elle a reçu.

### Préréglages de difficulté (valeurs proposées)

| Niveau | Longueur | Couleurs | Essais | Doublons |
|---|---|---|---|---|
| Facile | 4 | 4 | 12 | Non |
| Normal | 4 | 6 | 10 | Oui |
| Difficile | 5 | 8 | 10 | Oui |

Le joueur peut aussi régler ces paramètres manuellement dans l'écran de préparation, dans les bornes ci-dessus.

### Vérifications d'une série

Une série est refusée, avec une raison, dans ces cas :
- elle n'a pas la bonne longueur ;
- elle contient une couleur hors de la palette de la partie ;
- elle contient un doublon alors que les doublons sont interdits.

En solo, la série cachée est tirée au hasard dans le respect de ces règles. Le tirage doit pouvoir être rejoué à l'identique pour les tests.

## 4. Règle critique : calcul du retour

C'est la partie la plus sensible du jeu : les **couleurs en double** doivent être gérées correctement. Règle de calcul :

1. Les billes bien placées sont celles qui ont la même couleur à la même place dans le secret et dans la proposition.
2. Pour chaque couleur, on compte combien de fois elle apparaît dans le secret et dans la proposition, sur toute la série.
3. Le nombre de billes communes est, pour chaque couleur, le plus petit de ces deux comptes, additionnés sur toutes les couleurs.
4. Les billes mal placées sont les billes communes moins les billes bien placées.

### Tableau de cas de test calculés à la main

Notation : R = orange, B = bleu ciel, G = vert, Y = jaune, O = bleu, P = pourpre. Longueur 4 sauf mention contraire.

| # | Secret | Proposition | Bien placées | Mal placées |
|---|---|---|---|---|
| 1 | R G B Y | R G B Y | 4 | 0 |
| 2 | R G B Y | Y B G R | 0 | 4 |
| 3 | R R B G | R B B Y | 2 | 0 |
| 4 | R R R R | R G G G | 1 | 0 |
| 5 | R G G G | G R R R | 0 | 2 |
| 6 | R R G G | G G R R | 0 | 4 |
| 7 | R G B Y | R R R R | 1 | 0 |
| 8 | R R G B | R G R Y | 1 | 2 |
| 9 | R G B Y | P P P P | 0 | 0 |
| 10 | R R G G | R R R G | 3 | 0 |
| 11 | R R B B | R B R B | 2 | 2 |
| 12 | R G B Y O (longueur 5) | O R G B Y | 0 | 5 |

### Propriétés à vérifier systématiquement

- Bien placées + mal placées ne dépasse jamais la longueur de la série.
- Le retour ne change pas si on échange le secret et la proposition.
- Une proposition identique au secret donne tout bien placé et aucune mal placée.
- Sur un échantillon de séries tirées avec un tirage rejouable, les valeurs restent dans les bornes.

### Tests de validation et de génération

- Vérification d'une série : un cas par raison de refus, plus un cas valide.
- Tirage de la série cachée avec un tirage rejouable : longueur correcte, couleurs dans la palette, pas de doublons quand ils sont interdits, résultat identique pour un même tirage.

## 5. Machine à états de la partie

États de la partie :
- **Préparation de la série** (deux joueurs uniquement) : le codeur saisit la série cachée.
- **Passage d'appareil** : écran opaque entre les deux joueurs. Il ne connaît que la consigne à afficher, jamais la série.
- **Devinette** : la série cachée, les essais déjà joués.
- **Victoire** et **Défaite** : la série cachée et les essais joués.

### Transitions

| Depuis | Evénement | Vers |
|---|---|---|
| (démarrage, solo) | démarrer | Devinette, série tirée au hasard |
| (démarrage, deux joueurs) | démarrer | Préparation de la série |
| Préparation de la série | valider une série correcte | Passage d'appareil |
| Passage d'appareil | confirmer | Devinette, sans essai |
| Devinette | proposer une série correcte, gagnante | Victoire |
| Devinette | proposer une série correcte, essais épuisés | Défaite |
| Devinette | proposer une série correcte, sinon | Devinette, essai ajouté |
| Victoire / Défaite | rejouer | même mode, mêmes réglages, nouvelle partie |
| tout état | quit | retour au menu |

### Règles

- Une proposition ou un code invalide (selon les vérifications de la section 3) est refusé : l'état ne change pas et une erreur est exposée à l'interface.
- Les événements reçus dans un état qui ne les accepte pas sont refusés explicitement, jamais ignorés silencieusement.
- Victoire si toutes les billes sont bien placées. Défaite si le nombre d'essais atteint le maximum sans victoire.
- Si le dernier essai est gagnant, c'est une victoire, pas une défaite.

### Tests de la machine à états

Chaque transition du tableau, les événements invalides dans chaque état, la victoire au dernier essai, la défaite, rejouer dans les deux modes, et la validation refusée qui laisse l'état inchangé.

## 6. Ecrans et fonctionnalités

| Ecran | Rôle |
|---|---|
| Menu principal | Jouer en solo, jouer à deux, règles, réglages |
| Règles | Règles courtes et illustrées, adaptées à un enfant de 7 ans |
| Préparation | Choix du niveau ou des paramètres |
| Saisie de la série | Le codeur saisit la série (deux joueurs) |
| Passage d'appareil | Ecran opaque « Passe l'appareil à l'autre joueur » avec bouton de confirmation |
| Partie | Plateau, ligne en cours, palette |
| Résultat | Victoire ou défaite, affichage de la série, rejouer ou menu |

### Plateau de jeu

- Liste des essais précédents, chaque ligne montrant les billes jouées et la grille de retour.
- Ligne en cours, puis lignes vides restantes, grisées.
- Rangée de la série cachée affichée avec des points d'interrogation jusqu'à la fin de la partie.
- Compteur d'essais restants.
- Palette de couleurs en bas de l'écran, dans la zone du pouce.
- La ligne en cours reste visible : le plateau défile automatiquement vers elle.

### Interaction de saisie

- Principale : toucher une couleur de la palette remplit la prochaine case vide. Toucher une case remplie la vide.
- Optionnelle sur bureau et web : glisser-déposer, jamais comme seul moyen d'agir.
- Le bouton de validation n'est actif que lorsque toutes les cases sont remplies et que le code est valide.
- Si les doublons sont interdits, une couleur déjà utilisée dans la ligne est signalée comme indisponible (forme barrée ou grisée, avec un libellé d'accessibilité), et non masquée.
- L'essai en cours de construction n'appartient pas à l'état de la partie : il n'existe que sur l'écran tant qu'il n'est pas validé.

### Retour de l'essai

- « Bien placé » : icône pleine ou coche.
- « Mal placé » : icône creuse.
- « Absent » : aucune icône.
- Une légende est accessible depuis l'écran de jeu.
- Libellé d'accessibilité de chaque ligne : « 2 bien placées, 1 mal placée ».

### Libellés d'accessibilité propres au jeu

- Case : « case 2, vide » ou « case 2, vert, triangle ».
- Palette : « vert, triangle » avec l'indication si la couleur est indisponible.
- Ligne jouée : essai numéro, couleurs de gauche à droite, puis retour.

## 7. Sécurité du mode deux joueurs

- L'écran de saisie de la série est **remplacé** (et non empilé) par le passage d'appareil, pour que le bouton retour ne révèle jamais le code.
- Le passage d'appareil n'affiche pas le secret, ni dans l'arborescence de l'interface, ni dans une infobulle ou un libellé d'accessibilité.
- L'écran de devinette n'affiche jamais le secret avant la victoire ou la défaite. La partie le conserve car elle en a besoin pour calculer les retours, mais l'écran ne l'affiche pas dans cette phase.
- Un test d'interface vérifie que le secret n'apparaît ni à l'écran ni dans l'arbre sémantique pendant la devinette.

## 8. Tests d'interface propres au jeu

- Partie solo gagnée, partie solo perdue.
- Partie à deux joueurs : saisie du secret, écran de transition, devinette, résultat.
- Remplissage et vidage des cases.
- Bouton de validation désactivé tant que la ligne est incomplète.
- Couleur indisponible quand les doublons sont interdits.
- Libellés d'accessibilité des cases, de la palette et des lignes de retour.
- Secret absent de l'interface avant la fin de la partie.

## 9. Hors périmètre Mastermind

- Mode où l'ordinateur devine la série (solveur).
- Jeu sur deux appareils.
- Scores, statistiques, historique des parties.
- Toute fonction en ligne.

## 10. Décisions ouvertes

- **Sons** : exclus de la v1 sauf avis contraire.
- **Indices** pour les jeunes joueurs : exclus de la v1 sauf avis contraire.
- **Nom de l'application, icône et identité visuelle** : à définir.
- **Valeurs exactes des préréglages de difficulté** : proposées en section 3, à valider.
