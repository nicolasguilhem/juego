# Juego

Juego permet à un enfant de 10 à 12 ans d'inventer et de fabriquer son propre jeu 2D, en discutant avec lui comme avec un chef d'atelier. Il transforme l'idée de l'enfant en spécification, puis en identité visuelle, puis en application Flutter qui tourne sur l'ordinateur familial, et l'améliore ensuite à partir de ses retours.

Chaque jeu respecte une architecture technique stricte et commune (jeu 2D hors ligne, sans images, accessible de 7 à 77 ans), décrite dans [`docs/exemples/architecture-technique.md`](docs/exemples/architecture-technique.md).

## Les six étapes

| Station | Ce qui se passe |
|---|---|
| Mon idée | Juego discute avec l'enfant et remplit la fiche de son jeu. Les idées hors périmètre reçoivent une alternative. |
| Je valide | L'enfant valide la « carte d'identité » de son jeu, avec des exemples à deviner. |
| Mon style | L'enfant choisit l'ambiance, la couleur, les boutons, le nom et l'icône. |
| Je valide | L'enfant valide les maquettes des écrans. |
| Fabrication | Un agent de code (OpenCode) écrit le jeu dans une sandbox isolée ; juego vérifie tout. |
| Je teste et j'améliore | L'enfant joue, répond à un petit sondage et choisit les améliorations. |

## Démarrage rapide (adulte)

Prérequis : Node.js 22, git, Flutter avec la chaîne de compilation de bureau de votre système, Docker Sandboxes (`sbx`) et un ou plusieurs fournisseurs LLM compatibles avec l'API OpenAI. Le détail est dans le [guide d'installation](docs/installation.md).

```sh
npm install
mkdir -p ~/.juego && cp config.example.json ~/.juego/config.json   # puis l'adapter
export JUEGO_CLE_PRINCIPAL=...                                   # clés des fournisseurs
npm run juego -- diagnostic
npm run juego -- installer
npm start                                                        # ouvre http://127.0.0.1:4317 (premier lancement guidé)
```

## Documentation

- [Guide d'installation](docs/installation.md) — pour l'adulte, à faire une fois.
- [Guide d'utilisation](docs/guide-utilisateur.md) — pour l'enfant et l'adulte qui l'accompagne.
- [Fonctionnalités](docs/fonctionnalites.md) — ce que fait chaque phase, en détail.
- [Architecture](docs/architecture.md) — organisation du code, machine à états, flux de fabrication.
- [Sécurité et garde-fous](docs/securite-et-garde-fous.md) — isolation, contenus adaptés aux enfants, données.
- [Développement](docs/developpement.md) — tests, conventions, ajout d'un agent de code.
- [Limites et points à valider](docs/limites-et-points-a-valider.md) — ce qui reste à éprouver sur une vraie machine.
- [Journal des versions](CHANGELOG.md).

## Organisation du dépôt

```
src/
  domain/       machine à états de juego
  workshops/    phases 1 à 4 et 6 : entretiens, rédaction, maquettes, retours
  pipeline/     phase 5 : plan, fabrication, vérification, build
  agent/        adaptateur OpenCode
  sandbox/      pilote de Docker Sandboxes (sbx)
  checks/       contrôles statiques et couverture
  guardrails/   Gardien (contenus adaptés aux enfants)
  llm/          client compatible OpenAI, routage par niveau, budget
  storage/      projets sur disque, journal, versionnage git
  template/     gabarit Flutter, jetons de design, thème généré
  progress/     événements d'avancement traduits pour l'enfant
  server/       application locale (navigateur) : enfant, espace parent, configuration
lanceurs/           lanceurs double-clic (macOS, Windows, Linux)
  cli.ts        ligne de commande
template/flutter/   gabarit du projet de jeu (étape 1 du plan)
kit/juego-flutter/  kit sbx : SDK Flutter figé et cache pub hors ligne
docs/               documentation et entrants d'exemple (Mastermind)
test/               tests (node:test)
```

## État du projet

Version 0.1.0 : toutes les phases sont implémentées et couvertes par des tests automatisés (57 tests), avec des sandbox et des LLM simulés. Le premier essai sur une vraie installation reste à faire : voir [les points à valider](docs/limites-et-points-a-valider.md).

## Licence

[MIT](LICENSE).
