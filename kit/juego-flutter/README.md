# Kit « juego-flutter » (Docker Sandboxes, format v3)

Surcouche ajoutée par juego à chaque sandbox (agent et vérification) :
SDK Flutter figé (version en argument), cache pub pré-rempli avec les seuls
paquets autorisés, aucun accès réseau.

## Construire

    ./scripts/sync-kit.sh                  # recopie le pubspec.yaml du gabarit
    docker buildx build -f kit/juego-flutter/juego-flutter.yaml -t juego-flutter:dev kit/juego-flutter/

Juego peut aussi utiliser le dossier directement (`flutterKit: "./kit/juego-flutter"`) :
sbx construit le kit au premier usage.

## Validé (16 décembre 2026, sbx v0.55.0)

- Charges de travail `opencode` et `shell` : glibc, git et bash présents.
- `bash -lc` charge `/etc/profile.d` ; les liens `/usr/local/bin` servent de repli.
- `/etc/gitconfig` déclare `safe.directory = *` : sans lui, git refuse `/opt/flutter` pour l'utilisateur `agent`.
- `flutter pub get --offline`, `analyze` et `test` fonctionnent hors ligne.
- `/usr/local/bin/flutter` et `dart` sont des scripts qui définissent `PUB_CACHE` : le shell de l'agent n'est pas un shell de connexion et `/etc/profile.d` n'y est pas chargé.
- Ne pas ajouter de dossier sous `/home/agent` dans le kit : il en deviendrait propriété de `root` et juego n'y pourrait plus écrire.

## À maintenir

- Le pubspec.yaml du kit doit rester identique à celui du gabarit (sinon pub --offline échoue) : `./scripts/sync-kit.sh`.
