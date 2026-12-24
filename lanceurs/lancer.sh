#!/bin/sh
# Démarre juego et ouvre le navigateur. Utilisé par les lanceurs double-clic.
cd "$(dirname "$0")/.." || exit 1
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 24 ou plus récent est nécessaire (voir docs/installation.md)."
  printf "Appuie sur Entrée pour fermer."; read -r _
  exit 1
fi
[ -d node_modules ] || npm install
npm start
printf "Juego s'est arrêté. Appuie sur Entrée pour fermer."; read -r _
