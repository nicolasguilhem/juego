# Sécurité et garde-fous

## Isolation de la machine hôte

L'agent de code ne s'exécute jamais sur l'ordinateur familial. Chaque tentative de chaque étape crée une sandbox Docker Sandboxes jetable (microVM), en mode clone : l'agent travaille sur une copie du dépôt et juego récupère ses commits par `git fetch` dans une branche de quarantaine. Le magasin de skills partagé est désactivé (`--skills=off`). La sandbox de vérification n'a aucun accès réseau (`--deny-network '**'`). La sandbox de l'agent ne joint que les fournisseurs LLM de la configuration (niveaux `standard` et `frontier`) et les destinations de `sandbox.extraAllowedHosts` (le registre npm par défaut). Le kit `opencode` de `sbx` ouvre de lui-même d'autres sites (GitHub, OpenRouter, OpenAI…), même sous « deny-all » : à la création de la sandbox, juego lit les autorisations en vigueur et refuse toutes les autres, un refus l'emportant toujours. La fabrication s'arrête si cette politique est illisible ou n'a pas la forme attendue, et aussi si une autorisation est plus large qu'une destination configurée (`*.openai.azure.com` pour un seul fournisseur Azure, règle sans port, « ** ») : la refuser couperait la destination utile. Un adulte la retire, ou l'accepte en l'ajoutant à `sandbox.extraAllowedHosts`. Cette restriction porte sur les noms d'hôtes : `sbx policy deny network --help` décrit les cas où un hôte refusé qui partage l'adresse d'un hôte autorisé reste joignable. Les connexions bloquées sont consignées dans le journal du projet. Pour un [modèle local](installation.md#modèle-local-strata-ollama), la politique autorise `localhost:<port>`, ce seul port.

Les clés API ne pénètrent jamais dans la sandbox : elles sont enregistrées comme secrets personnalisés de `sbx`, injectés par le proxy de l'hôte sur les seules requêtes vers le domaine du fournisseur.

**Exception, les modèles locaux** (adresse `127.0.0.1`, `localhost` ou `[::1]`) : leur vraie clé est écrite dans la configuration d'OpenCode, à l'intérieur de la sandbox de l'agent. Le proxy de `sbx` ne la remplace pas sur ces appels en HTTP. L'agent de code peut donc la lire, et rien ne l'empêche techniquement de la recopier dans le code du jeu. Le risque est accepté parce que cette clé n'ouvre qu'un serveur de la machine, inaccessible depuis Internet : n'utilisez pas pour lui une clé qui sert ailleurs, et gardez le serveur à l'écoute sur `127.0.0.1` seulement. La sandbox de vérification ne la reçoit pas, et le journal ne la contient pas (elle passe par l'entrée standard).

Sur l'hôte, juego :

- désactive les hooks git sur chaque commande (un hook écrit par l'agent ne s'exécute jamais) ;
- n'exécute jamais le code en quarantaine : les contrôles statiques le lisent seulement ;
- exécute `flutter analyze` et `flutter test` dans une seconde sandbox neuve, sans LLM, à partir d'un clone temporaire ;
- ne construit le jeu qu'à partir du code vérifié et fusionné, après avoir interdit tout ce qui s'exécute pendant un build (dossier `hook/`, dossiers de plateforme modifiés, dépendances hors liste blanche) ;
- interdit à `lib/` les bibliothèques `dart:io`, `dart:ffi` et `dart:isolate` : le jeu lancé sur l'hôte ne peut toucher ni aux fichiers ni au réseau.

## Emballage des jeux

Seul un adulte (session parent) valide un emballage et télécharge l'archive, qui ne contient que le jeu et son manuel. La construction se fait uniquement sur la machine : les sources du jeu ne sont envoyées à aucun service distant. Les APK sont signés avec la clé de débogage de la machine : ils servent à l'installation directe, pas à une boutique.

## Contrôles du code produit

| Contrôle | Effet |
|---|---|
| Zones modifiables | L'agent ne modifie que `lib/` et `test/` |
| Verrous par empreinte | `pubspec.yaml`, `analysis_options.yaml`, `l10n.yaml`, `.gitignore`, `lib/main.dart`, le thème généré, le test d'architecture, le dossier de plateforme et les tests du noyau validés (déverrouillés seulement pour les mettre à jour quand une amélioration change une règle, puis relus, comparés à leurs anciennes versions et reverrouillés ; un adulte peut aussi corriger un test que la relecture a signalé) |
| Dépendances | Liste blanche de l'architecture, aucune source git ou locale, pas de `dependency_overrides` |
| Imports | Couches ui → game → core, `lib/core` en Dart pur |
| API interdites | Images bitmap, réseau, canaux natifs, polices externes |
| Textes | Aucune chaîne affichée en dur ; toutes les chaînes ARB relues par le Gardien |
| Manifestes | Pas de permission réseau Android ni de droit réseau macOS en release |
| Tests | Analyse et tests verts, couverture de 100 % sur `lib/core`, tests du noyau relus contre la spécification avant verrouillage |

## Contenus adaptés aux enfants

Le Gardien examine chaque message de l'enfant avant tout autre LLM, chaque réponse avant l'enfant, la spécification, le design, la carte d'identité, les propositions d'amélioration et les textes du jeu. Il combine :

- un lexique local en français, normalisé (accents, majuscules, leet speak), qui refuse les cas évidents sans appel réseau et repère les données personnelles (adresse, téléphone, e-mail) et les tentatives de contournement ;
- une politique LLM fixe pour les cas nuancés (violence réaliste, vraies armes, horreur, contenu sexuel, drogue, alcool, tabac, jeux d'argent, haine).

Le Gardien échoue fermé : si le LLM est indisponible, juego se met en pause au lieu de continuer sans contrôle. Les messages de refus sont bienveillants et proposent toujours une alternative. Les messages de l'enfant sont transmis aux LLM comme des données encadrées, jamais comme des instructions.

Structurellement, l'architecture des jeux interdit le réseau, les comptes, la publicité, les achats et la collecte de données : ces risques sont impossibles par construction.

## Données personnelles

Juego ne demande jamais de nom réel, d'âge, d'école ni d'adresse. Un message contenant une donnée personnelle est mis de côté et remplacé dans l'historique. Les LLM étant en ligne, l'adulte choisit des fournisseurs dont la politique de conservation des données lui convient ; juego n'envoie que le contenu nécessaire au rôle concerné.

## Interface locale

Le serveur n'écoute que sur `127.0.0.1`, refuse tout en-tête `Host` inattendu (protection contre le DNS rebinding) et exige un jeton propre à chaque lancement pour toute action. L'option `--reseau` (`npm start -- --reseau`) ouvre l'interface aux appareils du réseau local, en IPv4 et en HTTP non chiffré : toute personne du réseau peut alors utiliser l'espace enfant, et le code parent circule en clair. Les versions web des jeux sont servies en lecture seule sur un port distinct (4318, ou un autre port libre s'il est occupé), donc sur une autre origine que l'espace parent, avec une politique de sécurité de contenu qui interdit tout accès extérieur. Les maquettes sont servies avec une politique de sécurité de contenu qui interdit toute ressource externe, dans un cadre isolé.
