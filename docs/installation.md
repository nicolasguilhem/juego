# Guide d'installation (pour l'adulte)

L'installation est faite une fois par un adulte. Comptez une à deux heures, surtout pour Flutter et sa chaîne de compilation.

## 1. Prérequis

| Outil | Pourquoi | Vérification |
|---|---|---|
| Node.js 22 ou plus | Exécute l'usine | `node --version` |
| git | Versionne les projets | `git --version` |
| Flutter (stable) et la chaîne de bureau de votre système | Construit le jeu pour cet ordinateur | `flutter doctor` |
| Docker Sandboxes (`sbx`) et un compte Docker | Isole l'agent de code dans une microVM | `sbx version` |
| Virtualisation matérielle activée | Nécessaire aux microVM | `sbx diagnose` |
| Un ou plusieurs fournisseurs LLM compatibles OpenAI | Fait fonctionner les ateliers et l'agent | clé API |

Chaîne de compilation Flutter selon le système : Visual Studio avec la charge de travail « Développement Desktop en C++ » sous Windows ; Xcode sous macOS ; `clang`, `cmake`, `ninja-build`, `pkg-config` et `libgtk-3-dev` sous Linux. Suivez la documentation officielle de Flutter puis vérifiez que `flutter doctor` ne signale rien pour votre plateforme de bureau.

Docker Sandboxes s'installe comme un CLI autonome (`brew install docker/tap/sbx` sous macOS, `winget install Docker.sbx` sous Windows, paquet de la documentation Docker sous Linux). Connectez-vous avec `sbx login`.

## 2. Installer l'usine

```sh
git clone git@github.com:nicolasguilhem/juego.git
cd juego
npm install
npm run check        # vérification des types et tests automatisés
```

## 3. Configurer

```sh
mkdir -p ~/.usine
cp config.example.json ~/.usine/config.json
```

Dans `~/.usine/config.json` :

- `llm.providers` : un bloc par fournisseur, avec son URL de base (souvent terminée par `/v1`) et le nom de la variable d'environnement qui contiendra sa clé. La clé elle-même n'est jamais écrite dans ce fichier.
- `llm.tiers` : le modèle utilisé pour chaque niveau. Réservez le niveau `frontier` à un modèle capable de coder ; `light` peut être un petit modèle économique. Le modèle `frontier` doit gérer correctement l'appel d'outils, car l'agent de code en dépend.
- `llm.maxTokensPerProject` : plafond de consommation par projet pour les ateliers.
- `sandbox.pinnedSbxVersion` : la version de `sbx` que vous avez validée ; le diagnostic signale tout écart.
- `projectsDir` : dossier des projets de l'enfant (par défaut `~/UsineAJeux/projets`).

Le chemin de la configuration peut être changé avec la variable `USINE_CONFIG`.

Définissez ensuite les clés dans l'environnement de la session qui lance l'usine, par exemple :

```sh
export USINE_CLE_PRINCIPAL="..."
export USINE_CLE_ECONOMIQUE="..."
```

## 4. Préparer le kit Flutter des sandbox

Le kit `kit/usine-flutter` ajoute à chaque sandbox un SDK Flutter figé et un cache pub pré-rempli, sans accès réseau.

```sh
./scripts/sync-kit.sh
```

Par défaut, l'usine passe le dossier du kit à `sbx`, qui le construit au premier usage (cela prend plusieurs minutes). Vous pouvez aussi le construire et le publier vous-même, puis indiquer sa référence d'image dans `sandbox.flutterKit` :

```sh
docker buildx build -f kit/usine-flutter/usine-flutter.yaml -t <registre>/usine-flutter:0.1.0 kit/usine-flutter/ --push
```

## 5. Confier les clés aux sandbox et ouvrir le réseau

```sh
npm run usine -- installer
```

Pour chaque fournisseur utilisé par les niveaux `standard` et `frontier`, cette commande enregistre la clé comme secret personnalisé de `sbx`, limité au domaine du fournisseur : la sandbox ne voit qu'une valeur factice, remplacée par le proxy de l'hôte. Elle autorise aussi ce domaine dans la politique réseau, plus les destinations de `sandbox.extraAllowedHosts` (le registre npm par défaut, dont OpenCode a besoin pour installer son connecteur de fournisseur).

## 6. Vérifier

```sh
npm run usine -- diagnostic
```

Chaque ligne doit commencer par `OK`. En cas de doute, lancez un premier essai sur le jeu de référence :

```sh
npm run usine -- creer --nom "Mastermind" --spec docs/exemples/specification-mastermind.md --architecture docs/exemples/architecture-technique.md
npm run usine -- fabriquer mastermind --details
npm run usine -- jouer mastermind
```

## 7. Lancer l'interface pour l'enfant

```sh
npm start
```

Ouvrez `http://127.0.0.1:4317` dans le navigateur. L'interface n'est accessible que depuis cet ordinateur.

## Mise à jour

Avant de mettre à jour `sbx`, OpenCode ou Flutter, rejouez le projet de référence Mastermind. Les versions sont figées volontairement : ces outils évoluent vite et leurs options changent.
