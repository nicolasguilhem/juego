# Guide d'installation (pour l'adulte)

L'installation est faite une fois par un adulte. Comptez une à deux heures, surtout pour Flutter et sa chaîne de compilation.

## 1. Prérequis

| Outil | Pourquoi | Vérification |
|---|---|---|
| Node.js 24 ou plus | Exécute juego | `node --version` |
| git | Versionne les projets | `git --version` |
| Flutter (stable) et la chaîne de bureau de votre système | Construit le jeu pour cet ordinateur | `flutter doctor` |
| Docker Sandboxes (`sbx`) et un compte Docker | Isole l'agent de code dans une microVM | `sbx version` |
| Virtualisation matérielle activée | Nécessaire aux microVM | `sbx diagnose` |
| Un ou plusieurs fournisseurs LLM compatibles OpenAI | Fait fonctionner les ateliers et l'agent | clé API |

Chaîne de compilation Flutter selon le système : Visual Studio avec la charge de travail « Développement Desktop en C++ » sous Windows ; Xcode sous macOS ; `clang`, `cmake`, `ninja-build`, `pkg-config` et `libgtk-3-dev` sous Linux. Suivez la documentation officielle de Flutter puis vérifiez que `flutter doctor` ne signale rien pour votre plateforme de bureau.

Docker Sandboxes s'installe comme un CLI autonome (`brew install docker/tap/sbx` sous macOS, `winget install Docker.sbx` sous Windows, paquet de la documentation Docker sous Linux). Connectez-vous avec `sbx login`.

### Facultatif : emporter les jeux

- **Android** : SDK Android (outils en ligne de commande suffisants), licences acceptées avec `flutter doctor --android-licenses`, et un JDK.
- **Windows depuis WSL2** : Flutter et Visual Studio (« Développement Desktop en C++ ») installés côté Windows, avec `flutter.bat` dans le `PATH` de Windows.
- **Autres systèmes** : la version d'un système se construit sur un ordinateur de ce système.

## 2. Installer juego

```sh
git clone git@github.com:nicolasguilhem/juego.git
cd juego
npm install
npm run check        # vérification des types et tests automatisés
```

## 3. Configurer

```sh
mkdir -p ~/.juego
cp config.example.json ~/.juego/config.json
```

Dans `~/.juego/config.json` :

- `llm.providers` : un bloc par fournisseur, avec son URL de base (souvent terminée par `/v1`) et le nom de la variable d'environnement qui contiendra sa clé. La clé elle-même n'est jamais écrite dans ce fichier.
- `llm.tiers` : le modèle utilisé pour chaque niveau. Réservez le niveau `frontier` à un modèle capable de coder ; `light` peut être un petit modèle économique. Le modèle `frontier` doit gérer correctement l'appel d'outils, car l'agent de code en dépend.
- `llm.maxTokensPerProject` : plafond de consommation par projet pour les ateliers.
- `sandbox.pinnedSbxVersion` : la version de `sbx` que vous avez validée ; le diagnostic signale tout écart.
- `projectsDir` : dossier des projets de l'enfant (par défaut `~/Juego/projets`).

Le chemin de la configuration peut être changé avec la variable `JUEGO_CONFIG`.

Définissez ensuite les clés dans l'environnement de la session qui lance juego, par exemple :

```sh
export JUEGO_CLE_PRINCIPAL="..."
export JUEGO_CLE_ECONOMIQUE="..."
```

## 4. Préparer le kit Flutter des sandbox

Le kit `kit/juego-flutter` ajoute à chaque sandbox un SDK Flutter figé et un cache pub pré-rempli, sans accès réseau.

```sh
./scripts/sync-kit.sh
```

Par défaut, juego passe le dossier du kit à `sbx`, qui le construit au premier usage (cela prend plusieurs minutes). Vous pouvez aussi le construire et le publier vous-même, puis indiquer sa référence d'image dans `sandbox.flutterKit` :

```sh
docker buildx build -f kit/juego-flutter/juego-flutter.yaml -t <registre>/juego-flutter:0.1.0 kit/juego-flutter/ --push
```

## 5. Confier les clés aux sandbox et ouvrir le réseau

```sh
npm run juego -- installer
```

Pour chaque fournisseur utilisé par les niveaux `standard` et `frontier`, cette commande enregistre la clé comme secret personnalisé de `sbx`, limité au domaine du fournisseur : la sandbox ne voit qu'une valeur factice (sauf pour un [modèle local](#modèle-local-strata-ollama)), remplacée par le proxy de l'hôte. Elle autorise aussi ce domaine dans la politique réseau, plus les destinations de `sandbox.extraAllowedHosts` (le registre npm par défaut, dont OpenCode a besoin pour installer son connecteur de fournisseur).

### Modèle local (Strata, Ollama…)

Un modèle qui tourne sur la machine se déclare avec son adresse locale :

```json
{ "id": "localstrata", "baseUrl": "http://127.0.0.1:8080/v1", "apiKeyEnv": "STRATA_API_KEY" }
```

La variable nommée par `apiKeyEnv` doit contenir la clé attendue par le serveur (n'importe quelle valeur s'il n'en demande pas). juego adapte le reste tout seul :

| Qui appelle | Adresse utilisée |
|---|---|
| juego (entretiens, rédaction, Gardien, relecture) | `baseUrl`, telle quelle |
| l'agent de code, dans sa sandbox | `http://host.docker.internal:<port>/v1` : le `127.0.0.1` d'une sandbox la désigne elle-même |
| la politique réseau de `sbx` | `localhost:<port>` : le proxy traduit `host.docker.internal` avant de l'appliquer |

La clé d'un modèle local est écrite dans la sandbox de l'agent : voir [Sécurité et garde-fous](securite-et-garde-fous.md). `juego installer` n'enregistre pas de secret `sbx` pour ce fournisseur et retire celui qu'une version précédente avait créé.

Sous WSL2, avec un serveur lancé sous Windows, activez le mode réseau « mirrored » (`networkingMode=mirrored` dans `.wslconfig`, section `[wsl2]`) pour que `127.0.0.1` mène à Windows. Vérification depuis WSL : `curl http://127.0.0.1:8080/v1/models` doit répondre (`401` sans clé est normal).

Si le modèle est injoignable ou refuse la clé, la fabrication s'arrête dès le premier essai et le rapport pour l'adulte en donne la cause (`ECONNREFUSED` : serveur arrêté ou mauvais port).

## 6. Vérifier

```sh
npm run juego -- diagnostic
```

Chaque ligne doit commencer par `OK`. En cas de doute, lancez un premier essai sur le jeu de référence :

```sh
npm run juego -- creer --nom "Mastermind" --spec docs/exemples/specification-mastermind.md --architecture docs/exemples/architecture-technique.md
npm run juego -- fabriquer mastermind --details
npm run juego -- jouer mastermind
```

## 7. Lancer l'application

```sh
npm start
```

Le navigateur s'ouvre sur `http://127.0.0.1:4317` (option `--sans-navigateur` pour ne pas l'ouvrir). L'application n'est accessible que depuis cet ordinateur.

Pour les adultes qui préfèrent ne pas utiliser le terminal, le dossier `lanceurs/` contient un lanceur à double-cliquer : `Juego.command` (macOS), `Juego.bat` (Windows) et `juego.desktop` (Linux). Ils installent les dépendances au premier lancement, démarrent juego et ouvrent le navigateur. Une fenêtre de terminal reste ouverte pendant que juego tourne : la fermer arrête juego.

### Premier lancement

Sans configuration, l'application démarre quand même et guide l'adulte :

1. **Code parent** : l'adulte choisit un code (4 caractères ou plus). Il est stocké haché (scrypt, sel aléatoire) dans `~/.juego/parent.json` (variable `JUEGO_CODE_PARENT` pour un autre emplacement) ; il ne peut pas être redéfini sans connaître l'ancien. Après 5 erreurs consécutives, les essais sont bloqués 30 secondes, durée doublée à chaque nouvelle série.
2. **Configuration** : onglet « Configuration » (fournisseurs, niveaux de modèles, rôles, limites, réglages de l'atelier). Le formulaire écrit `~/.juego/config.json` ; les clés restent dans des variables d'environnement, le formulaire n'en demande que le nom.
3. **Vérification** : section « Vérification » de l'onglet « Configuration » (équivalent de `juego diagnostic` et `juego installer`, avec l'action corrective de chaque point en échec).

Variable d'environnement : les clés doivent être définies dans l'environnement du processus qui lance juego, y compris pour les lanceurs double-clic.

## Mise à jour

Avant de mettre à jour `sbx`, OpenCode ou Flutter, rejouez le projet de référence Mastermind. Les versions sont figées volontairement : ces outils évoluent vite et leurs options changent.
