# Spécification fonctionnelle — Mastermind

Ce document décrit uniquement ce qui est **propre au Mastermind** : règles, fonctionnalités, modèle de domaine, états, écrans et tests. Toute la partie technique (stack, structure du projet, couches, accessibilité générale, stratégie de tests, conventions) est dans **`architecture-technique.md`**, qui doit être suivi en même temps que ce fichier. En cas de conflit, ce fichier prévaut pour les règles du jeu et `architecture-technique.md` prévaut pour les choix techniques.

Le texte est en français, les identifiants de code sont en anglais.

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

## 3. Modèle de domaine (`lib/core`)

```dart
/// Couleurs de billes. Les N premières sont utilisées selon GameConfig.colorCount.
/// Chaque valeur correspond au jeton de même nom dans la palette accessible
/// de architecture-technique.md (couleur et forme).
enum PegColor { orange, skyBlue, green, yellow, blue, vermilion, purple, gray }

enum GameMode { solo, twoPlayers }

class GameConfig {
  const GameConfig({
    required this.mode,
    this.codeLength = 4,
    this.colorCount = 6,
    this.maxAttempts = 10,
    this.allowDuplicates = true,
  });

  final GameMode mode;
  final int codeLength;     // 3 à 6
  final int colorCount;     // 4 à 8, au plus PegColor.values.length
  final int maxAttempts;    // 6 à 15
  final bool allowDuplicates;
  // Contrainte : si allowDuplicates est faux, colorCount >= codeLength.
  List<PegColor> get palette => PegColor.values.take(colorCount).toList();
}

class Code {
  const Code(this.pegs);
  final List<PegColor> pegs;
  // Egalité par valeur (== et hashCode), liste non modifiable.
}

/// Nommé GuessFeedback pour ne pas entrer en collision avec la classe
/// Feedback de Flutter.
class GuessFeedback {
  const GuessFeedback({required this.wellPlaced, required this.misplaced});
  final int wellPlaced;   // bonne couleur, bonne position
  final int misplaced;    // bonne couleur, mauvaise position
  int absent(int codeLength) => codeLength - wellPlaced - misplaced;
  bool isWin(int codeLength) => wellPlaced == codeLength;
}

class Attempt {
  const Attempt({required this.guess, required this.feedback});
  final Code guess;
  final GuessFeedback feedback;
}
```

### Fichiers de `lib/core`

```
peg_color.dart
code.dart
game_config.dart
guess_feedback.dart
feedback_calculator.dart
code_validator.dart
code_generator.dart
```

### Préréglages de difficulté (valeurs proposées)

| Niveau | Longueur | Couleurs | Essais | Doublons |
|---|---|---|---|---|
| Facile | 4 | 4 | 12 | Non |
| Normal | 4 | 6 | 10 | Oui |
| Difficile | 5 | 8 | 10 | Oui |

Le joueur peut aussi régler ces paramètres manuellement dans l'écran de préparation, dans les bornes de `GameConfig`.

### Fonctions du noyau

```dart
GuessFeedback computeFeedback(Code secret, Code guess);

/// Retourne null si le code est valide, sinon la raison de l'invalidité.
CodeValidationError? validateCode(Code code, GameConfig config);
enum CodeValidationError { wrongLength, colorOutsidePalette, duplicatesNotAllowed }

/// Le générateur aléatoire est injecté pour des tests déterministes.
Code generateSecret(GameConfig config, Random random);
```

## 4. Règle critique : calcul du retour

C'est la partie la plus sensible du jeu. L'implémentation doit gérer correctement les **couleurs en double**. Algorithme obligatoire :

1. `wellPlaced` = nombre de positions `i` où `secret[i] == guess[i]`.
2. Pour chaque couleur `c`, compter `countSecret(c)` et `countGuess(c)` sur **toute** la série.
3. `common` = somme sur toutes les couleurs de `min(countSecret(c), countGuess(c))`.
4. `misplaced` = `common - wellPlaced`.

Ne pas implémenter le retour par une double boucle naïve qui marque des positions : se conformer à l'algorithme ci-dessus.

### Tableau de cas de test (à implémenter avant le code)

Notation : R = orange, B = skyBlue, G = green, Y = yellow, O = blue, P = purple. Longueur 4 sauf mention contraire.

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

- `wellPlaced + misplaced <= codeLength`.
- `computeFeedback(a, b) == computeFeedback(b, a)` (symétrie).
- `computeFeedback(a, a).wellPlaced == codeLength` et `misplaced == 0`.
- Sur un échantillon de séries tirées avec une graine fixe, aucune exception et valeurs dans les bornes.

### Tests de validation et de génération

- `validateCode` : un cas par valeur de `CodeValidationError`, plus un cas valide.
- `generateSecret` avec graine fixe : longueur correcte, couleurs dans la palette, absence de doublons quand ils sont interdits, résultat identique pour une même graine.

## 5. Machine à états de la partie (`lib/game`)

```dart
sealed class GameState {
  const GameState(this.config);
  final GameConfig config;
}

class CodeMaking extends GameState { ... }                      // mode deux joueurs uniquement
class Handoff extends GameState { final Code secret; ... }      // transition entre les joueurs
class Guessing extends GameState {
  final Code secret;
  final List<Attempt> attempts;
  ...
}
class Won extends GameState  { final Code secret; final List<Attempt> attempts; ... }
class Lost extends GameState { final Code secret; final List<Attempt> attempts; ... }
```

### Transitions

| Depuis | Evénement | Vers |
|---|---|---|
| (démarrage, solo) | `start(config)` | `Guessing` avec secret généré |
| (démarrage, deux joueurs) | `start(config)` | `CodeMaking` |
| `CodeMaking` | `submitSecret(code)` valide | `Handoff` |
| `Handoff` | `confirmHandoff()` | `Guessing` (attempts vide) |
| `Guessing` | `submitGuess(code)` valide, gagnant | `Won` |
| `Guessing` | `submitGuess(code)` valide, essais épuisés | `Lost` |
| `Guessing` | `submitGuess(code)` valide, sinon | `Guessing` (essai ajouté) |
| `Won` / `Lost` | `restart()` | même mode, mêmes paramètres, nouvelle partie |
| tout état | `quit()` | retour au menu |

### Règles

- Une proposition ou un code invalide (selon `validateCode`) est refusé : l'état ne change pas et une erreur est exposée à l'interface.
- Les événements reçus dans un état qui ne les accepte pas sont refusés explicitement, jamais ignorés silencieusement.
- `Won` si `wellPlaced == codeLength`. `Lost` si le nombre d'essais atteint `maxAttempts` sans victoire.
- Si le dernier essai est gagnant, l'état est `Won`, pas `Lost`.

### Fichiers de `lib/game`

```
game_state.dart
game_controller.dart       Notifier : start, submitSecret, confirmHandoff,
                           submitGuess, restart, quit
providers.dart             générateur aléatoire injectable
```

### Tests de la machine à états

Chaque transition du tableau, les événements invalides dans chaque état, la victoire au dernier essai, la défaite, `restart` dans les deux modes, et la validation refusée qui laisse l'état inchangé.

## 6. Ecrans et fonctionnalités

| Ecran | Rôle |
|---|---|
| `MainMenuScreen` | Jouer en solo, jouer à deux, règles, réglages |
| `RulesScreen` | Règles courtes et illustrées, adaptées à un enfant de 7 ans |
| `SetupScreen` | Choix du niveau ou des paramètres |
| `CodeMakingScreen` | Le codeur saisit la série (deux joueurs) |
| `HandoffScreen` | Ecran opaque « Passe l'appareil à l'autre joueur » avec bouton de confirmation |
| `GameScreen` | Plateau, ligne en cours, palette |
| `ResultScreen` | Victoire ou défaite, affichage de la série, rejouer ou menu |

### Composants graphiques (`lib/ui/widgets`)

| Composant | Rôle |
|---|---|
| `PegWidget` | Bille : couleur et forme issues de la palette accessible |
| `CodeRow` | Ligne de billes (essai joué, ligne en cours ou série cachée) |
| `FeedbackGrid` | Petite grille de retour à côté d'une ligne jouée |
| `PaletteBar` | Barre de sélection des couleurs |
| `AttemptBoard` | Liste des essais, ligne en cours et lignes restantes |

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
- L'essai en cours de construction est un état local à l'interface, pas un état de `game`.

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

- `CodeMakingScreen` est **remplacé** (et non empilé) par `HandoffScreen`, pour que le bouton retour ne révèle jamais le code.
- `HandoffScreen` n'affiche pas le secret, ni dans l'arbre de widgets, ni dans une infobulle ou un libellé d'accessibilité.
- L'écran de devinette n'affiche jamais le secret avant `Won` ou `Lost`. L'état `Guessing` le porte car le contrôleur en a besoin, mais l'interface ne le lit pas dans cette phase.
- Un test d'interface vérifie que le secret n'apparaît ni à l'écran ni dans l'arbre sémantique pendant `Guessing`.

## 8. Tests d'interface propres au jeu

- Partie solo gagnée, partie solo perdue.
- Partie à deux joueurs : saisie du secret, écran de transition, devinette, résultat.
- Remplissage et vidage des cases.
- Bouton de validation désactivé tant que la ligne est incomplète.
- Couleur indisponible quand les doublons sont interdits.
- Libellés `Semantics` des cases, de la palette et des lignes de retour.
- Secret absent de l'interface avant la fin de la partie.

## 9. Plan d'implémentation Mastermind

Suit le plan générique de `architecture-technique.md` (section 14), avec le contenu suivant pour chaque étape :

1. **Initialisation** : étape générique, sans particularité.
2. **Noyau** : section 3 et section 4 ; les 12 cas de test du tableau sont écrits **avant** `computeFeedback`.
3. **Machine à états et contrôleur** : section 5, les deux modes testés sans interface.
4. **Composants d'interface** : `PegWidget`, `CodeRow`, `FeedbackGrid`, `PaletteBar`, `AttemptBoard`.
5. **Ecrans de jeu** : `GameScreen` et `ResultScreen`, puis le mode solo de bout en bout.
6. **Mode deux joueurs** : `CodeMakingScreen`, `HandoffScreen`, section 7.
7. **Menu, règles, réglages** : `MainMenuScreen`, `RulesScreen`, `SetupScreen`, préréglages de difficulté.
8. **Finition** : étape générique.

## 10. Hors périmètre Mastermind

- Mode où l'ordinateur devine la série (solveur).
- Jeu sur deux appareils.
- Scores, statistiques, historique des parties.
- Toute fonction en ligne.

## 11. Décisions ouvertes

- **Sons** : exclus de la v1 sauf avis contraire.
- **Indices** pour les jeunes joueurs : exclus de la v1 sauf avis contraire.
- **Nom de l'application, icône et identité visuelle** : à définir.
- **Valeurs exactes des préréglages de difficulté** : proposées en section 3, à valider.
