# Architecture technique — jeu 2D hors ligne multiplateforme

Ce document décrit uniquement l'architecture technique. Il est **indépendant de tout jeu** et sert de socle pour implémenter n'importe quel jeu du même type : 2D, hors ligne, tour par tour ou à événements simples, joueurs de 7 à 77 ans, sans sprites.

Les règles et fonctionnalités d'un jeu précis vivent dans un fichier de spécification séparé (voir la section 15). Un agent de code doit suivre ce document tel quel ; toute déviation doit être signalée et justifiée. Le texte est en français, les identifiants de code sont en anglais (choisis par l'agent de code : la spécification, elle, n'en contient pas).

## 1. Périmètre

Jeux visés par cette architecture :

- 2D, sans moteur de jeu : le rendu repose sur les widgets Flutter, les animations implicites et `CustomPainter`.
- **Pas de sprites** ni d'images bitmap : les éléments graphiques (pions, cartes, icônes, formes) sont dessinés par le code ou issus d'icônes vectorielles.
- Entièrement **hors ligne**, sans compte ni service distant.
- Interactions par toucher, souris et clavier ; pas de boucle de jeu temps réel ni de physique.
- Public de 7 à 77 ans : l'accessibilité et la simplicité sont des exigences de premier rang.
- Cibles : Android, iOS, web, Windows, macOS, Linux.

Hors de ce périmètre : jeux d'action en temps réel, physique, 3D, jeux en ligne. Ils demanderaient un autre socle (par exemple un moteur de jeu).

## 2. Contraintes non négociables

- Aucun accès réseau : pas de backend, pas d'API, pas de compte, pas de télémétrie, pas de publicité, pas de SDK tiers de suivi. La permission `INTERNET` ne doit pas figurer dans le manifeste Android de release.
- Aucune persistance dans la version initiale : l'état vit en mémoire. La persistance est seulement **préparée** (section 11).
- Le dossier `lib/core` est du **Dart pur** : aucun import de `package:flutter`, aucune dépendance externe.
- La logique de jeu ne dépend jamais de l'interface ; l'interface ne contient aucune règle de jeu.
- L'accessibilité (section 9) n'est pas optionnelle.

## 3. Stack technique

| Élément | Choix |
|---|---|
| Framework | Flutter (dernière version stable), Dart 3 |
| Gestion d'état | `flutter_riverpod` (avec `Notifier`) |
| Navigation | `Navigator` intégré, sans package de routage |
| Localisation | `flutter_localizations` + `intl`, fichiers ARB, français par défaut |
| Lints | `flutter_lints` |
| Tests | `flutter_test` uniquement |

N'ajouter aucune autre dépendance sans justification. Installer les paquets avec `flutter pub add` pour obtenir les versions compatibles.

## 4. Structure du projet

```
lib/
  main.dart
  core/                      Dart pur : règles et modèle du jeu
  game/                      état de partie et orchestration
    game_state.dart
    game_controller.dart
    providers.dart
  settings/
    settings_repository.dart       interface + implémentation en mémoire
  ui/
    app.dart
    theme/
    screens/                       menu, règles, réglages, jeu, résultat
    widgets/                       composants graphiques réutilisables
  l10n/
    app_fr.arb
test/
  core/
  game/
  ui/
  architecture_test.dart
```

Les fichiers de `core` sont nommés par l'agent de code selon le domaine du jeu ; la spécification est purement fonctionnelle et ne contient aucun nom de fichier ni de type.

**Règle de dépendance** : `ui` → `game` → `core`. Jamais l'inverse. `settings` est lu par `game` et `ui`.

## 5. Couche `core` : le noyau de règles

Principes :

- Types **immuables** (`final`, constructeurs `const`), égalité par valeur pour les petits objets de domaine.
- Fonctions **pures** : mêmes entrées, mêmes sorties, aucun effet de bord.
- L'**aléatoire est injecté** (`Random` passé en paramètre) : aucun appel direct à un générateur global. Les tests utilisent une graine fixe.
- La validation retourne une **valeur d'erreur typée** (enum ou classe `sealed`) ou `null` : ne pas l'exprimer par des exceptions pour les cas attendus.
- Aucune dépendance à l'interface, au temps, au système de fichiers ou au réseau.
- Utiliser les fonctionnalités de Dart 3 (`sealed`, enums améliorés, records, pattern matching) quand elles clarifient le code.

Le noyau expose au minimum : le modèle du domaine, la configuration de partie, les fonctions de règles, la validation des actions du joueur et, si le jeu en a besoin, la génération aléatoire.

## 6. Couche `game` : état de partie et orchestration

### Etat

L'état d'une partie est une hiérarchie **`sealed`** : un type par phase du jeu, chacun ne portant que les données utiles à cette phase.

```dart
sealed class GameState {
  const GameState(this.config);
  final GameConfig config;
}
// Exemples de sous-types : une phase de préparation, une phase de jeu,
// une phase terminale gagnée, une phase terminale perdue.
```

### Machine à états

- Les transitions sont décrites dans un **tableau** de la spécification du jeu (état de départ, événement, état d'arrivée).
- Un événement invalide (action interdite dans la phase courante ou donnée invalide) **ne change pas l'état**. Il est refusé avec une erreur explicite exposée à l'interface.
- Aucun changement d'état silencieux ou incorrect n'est toléré.

### Contrôleur

- Un `Notifier` Riverpod expose les événements du jeu sous forme de méthodes (`start`, actions de jeu, `restart`, `quit`).
- Il reçoit le générateur aléatoire et les dépendances par injection via des providers, pour les remplacer dans les tests.
- Il ne contient aucun code Flutter (pas de `BuildContext`, pas de widgets).

### Informations cachées

Si le jeu comporte une information que le joueur ne doit pas voir (une série secrète, la main d'un adversaire) :

- L'état de jeu peut la porter, car le contrôleur en a besoin.
- Les écrans ne la lisent que dans les phases où elle peut être révélée.
- Un test d'interface vérifie qu'elle n'apparaît ni à l'écran, ni dans l'arbre sémantique, avant sa révélation.

## 7. Couche `ui` : interface

### Principes

- Chaque écran lit l'état via Riverpod et envoie des événements au contrôleur. Il ne décide jamais d'une règle.
- L'**état purement visuel** (case sélectionnée, ligne en cours de construction, animation en cours) est local à l'écran ou au widget. Il n'entre ni dans `core` ni dans `game`.
- Les composants graphiques réutilisables vivent dans `ui/widgets/` et sont indépendants de l'écran qui les utilise.

### Squelette d'écrans commun

| Ecran | Rôle |
|---|---|
| Menu principal | Choix du mode, accès aux règles et aux réglages |
| Règles | Règles courtes et illustrées, compréhensibles par un enfant de 7 ans |
| Réglages ou préparation | Niveau de difficulté et paramètres de partie |
| Ecran de jeu | Plateau et commandes |
| Ecran de résultat | Victoire ou défaite, rejouer, retour au menu |

Les jeux peuvent ajouter des écrans (par exemple une transition entre joueurs).

### Rendu sans sprites

- Les éléments de jeu sont dessinés avec des widgets (`Container`, `DecoratedBox`) ou un `CustomPainter`.
- Les formes sont **paramétrées** (couleur, forme, taille) et non codées en dur par élément.
- Les icônes viennent de `Icons` ou sont dessinées. Pas d'images bitmap nécessaires.
- Ne pas dépendre de polices ou de ressources externes non incluses dans le projet.

### Jeu à plusieurs sur un même appareil

- Toute phase qui contient une information cachée est **remplacée** (et non empilée) dans la navigation, pour que le bouton retour ne la révèle jamais.
- Un écran de transition opaque (« Passe l'appareil ») sépare les phases de deux joueurs.
- Cet écran n'affiche ni ne contient l'information cachée, ni dans l'arbre de widgets, ni dans un libellé d'accessibilité.

### Mise en page adaptative

| Largeur | Disposition |
|---|---|
| < 600 dp | Une colonne, commandes en bas de l'écran, dans la zone du pouce |
| 600 à 1024 dp | Zone de jeu centrée, largeur maximale d'environ 560 dp |
| > 1024 dp | Zone de jeu centrée, panneau latéral optionnel pour règles et réglages |

Gérer portrait et paysage. Le contenu défile verticalement si nécessaire, sans masquer les commandes principales.

### Interaction

- Principale : toucher. Prévoir une alternative non gestuelle : le glisser-déposer ne doit jamais être le seul moyen d'agir.
- Bureau et web : souris et clavier, avec focus visible et activation par Entrée ou Espace.
- Confirmations (quitter une partie, abandon) construites dans l'interface, avec des boutons clairement libellés.

## 8. Thème et design

- Un thème central dans `ui/theme/` : couleurs, typographie, espacements, rayons, durées d'animation. Aucun style en dur dans les écrans.
- Thèmes clair et sombre qui suivent le réglage du système.
- Animations sobres, courtes, qui expliquent ce qui change (apparition d'un pion, retournement d'une carte) plutôt que de décorer.

## 9. Accessibilité (obligatoire)

- **Ne jamais s'appuyer sur la couleur seule** : chaque élément coloré a aussi une forme, un motif ou un libellé qui le distingue.
- **Palette de référence adaptée au daltonisme** (base Okabe-Ito), à utiliser pour tout jeu qui a besoin de couleurs distinctes :

| Jeton | Couleur | Forme associée |
|---|---|---|
| orange | `#E69F00` | cercle |
| skyBlue | `#56B4E9` | carré |
| green | `#009E73` | triangle |
| yellow | `#F0E442` | losange |
| blue | `#0072B2` | étoile |
| vermilion | `#D55E00` | croix |
| purple | `#CC79A7` | hexagone |
| gray | `#999999` | cœur |

Utiliser les premiers jetons en priorité quand le jeu a moins de huit couleurs.

- Cibles tactiles d'au moins **48 × 48 dp**.
- Texte qui respecte la mise à l'échelle du système jusqu'à **200 %**, sans troncature ni chevauchement.
- Contraste conforme à **WCAG AA** au minimum, dans les deux thèmes.
- Libellés **`Semantics`** en français pour chaque élément interactif, chaque information de jeu (état d'une case, résultat d'un coup) et chaque bouton.
- Respect de la préférence de **réduction des animations** (`MediaQuery.disableAnimations`) : transitions instantanées ou très sobres.
- Vocabulaire simple, phrases courtes, consignes illustrées pour les plus jeunes. Au moins deux niveaux de difficulté sont proposés quand le jeu s'y prête.
- Pas de limite de temps stressante imposée par défaut.
- Performance : viser un rendu fluide sur des appareils d'entrée de gamme ; éviter les animations coûteuses et les reconstructions inutiles de grands arbres de widgets.

## 10. Localisation

- Toutes les chaînes affichées sont dans `l10n/app_fr.arb`. Aucune chaîne en dur dans l'interface.
- Le français est la seule langue de la v1, mais la structure permet d'ajouter d'autres langues sans toucher au code des écrans.
- Les libellés d'accessibilité sont aussi localisés.

## 11. Persistance préparée (non implémentée en v1)

Une interface isole tout stockage futur :

```dart
abstract interface class SettingsRepository {
  // Méthodes définies selon les besoins du jeu (dernière configuration, par exemple).
}

class InMemorySettingsRepository implements SettingsRepository { ... }
```

Seule l'implémentation en mémoire existe en v1. Une future version pourra ajouter une implémentation persistante sans modifier le reste du code. Aucun autre stockage (scores, historique, statistiques) n'est à créer.

## 12. Stratégie de tests

Les tests sont un livrable à part entière, écrits **avant ou avec** le code, et non ajoutés à la fin.

- **`test/core/`** : tous les cas de la spécification (tableau d'exemples avec résultat attendu), propriétés générales, chaque cas d'erreur de validation, génération aléatoire avec graine fixe. Couverture visée de 100 % des lignes de `core`.
- **`test/game/`** : chaque transition de la machine à états, y compris les événements invalides, les cas limites (dernier essai, première action) et tous les modes de jeu.
- **`test/ui/`** : tests de widgets pour les parcours clés (partie gagnée, partie perdue, partie à plusieurs, validation désactivée tant que l'action est incomplète) et vérification des libellés `Semantics`.
- **`test/architecture_test.dart`** : vérifie qu'aucun fichier de `lib/core` n'importe `package:flutter`, et qu'aucun fichier de `lib/` n'importe `dart:io` pour du réseau ni un package HTTP.

Commandes à faire passer avant toute livraison :

```
flutter analyze
flutter test
```

Un test d'une règle sensible s'écrit d'abord à partir d'exemples calculés à la main dans la spécification, pas à partir du comportement du code généré.

## 13. Conventions de code

- Modèles immuables, constructeurs `const`, égalité par valeur pour les petits objets de domaine.
- Pas d'état global mutable ni de singleton : tout passe par Riverpod ou par injection.
- Fonctions et classes courtes, un fichier par concept.
- Pas de logique de jeu dans les widgets.
- Commentaires de documentation (`///`) sur les types publics de `core` et `game`.
- Nommer les types de domaine pour éviter les collisions avec les classes de Flutter (par exemple `GuessFeedback` plutôt que `Feedback`).
- Le code doit passer `flutter analyze` sans avertissement.

## 14. Plan d'implémentation générique (ordre imposé)

1. **Initialisation** : projet Flutter, structure de dossiers, lints, localisation, thème, `architecture_test.dart`.
   *Critère* : `flutter analyze` et `flutter test` passent.
2. **Noyau** : modèle du domaine, règles, validation, génération. Les tests issus de la spécification sont écrits **avant** l'implémentation.
   *Critère* : couverture de 100 % de `core`, tests verts.
3. **Machine à états et contrôleur** : `GameState`, contrôleur, providers, tests de toutes les transitions.
   *Critère* : tous les modes jouables par tests, sans interface.
4. **Composants d'interface** : widgets réutilisables avec leurs libellés d'accessibilité.
   *Critère* : tests de widgets verts.
5. **Ecrans de jeu** : écran de jeu et écran de résultat, puis le mode le plus simple de bout en bout.
   *Critère* : une partie jouable de l'accueil à la fin.
6. **Modes supplémentaires** : jeu à plusieurs, sécurité de navigation des informations cachées.
7. **Menu, règles, réglages** : écrans d'accueil et paramètres de difficulté.
8. **Finition** : mise en page adaptative, thème sombre, réduction des animations, audit d'accessibilité, vérification de l'absence de permission réseau dans le manifeste Android de release.

À chaque étape, l'agent s'arrête quand les critères sont remplis et que les tests passent, avant de passer à la suivante.

## 15. Utiliser ce document pour un nouveau jeu

Ce document attend, en entrée, un **fichier de spécification du jeu** qui fournit :

- Les règles et le vocabulaire du jeu, en français.
- Les modes de jeu et leurs paramètres, avec les préréglages de difficulté.
- Le modèle de domaine : les données du jeu et leurs bornes, **décrites en langage naturel, sans code**.
- Les règles de calcul, décrites en français, et leurs **cas de test calculés à la main**.
- Les états et le tableau de transitions de la machine à états.
- La liste des écrans propres au jeu et la disposition du plateau.
- Les informations cachées éventuelles et la façon de les protéger.
- Les éléments hors périmètre et les décisions encore ouvertes.

Le fichier de spécification est purement fonctionnel (ni code, ni noms de types, de fonctions ou de fichiers) : c'est l'agent de code qui en tire la structure, à la fabrication. Il ne répète pas ce document : il s'y réfère et ne décrit que ce qui est propre au jeu.

## 16. Hors périmètre de cette architecture

- Toute fonction en ligne : comptes, classements, multijoueur, synchronisation.
- Jeu sur plusieurs appareils (réseau local, Bluetooth).
- Stockage de données par défaut : scores, statistiques, parties sauvegardées.
- Publicité, achats intégrés, analytics, rapports de plantage tiers.
- 3D, moteur de jeu externe, sprites et ressources bitmap.
