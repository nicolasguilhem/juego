#!/usr/bin/env sh
# Recopie le pubspec.yaml du gabarit dans le kit : le cache pub hors ligne doit
# contenir exactement les paquets que le gabarit déclare.
set -eu
cd "$(dirname "$0")/.."
cp template/flutter/pubspec.yaml kit/usine-flutter/pubspec.yaml
echo "kit/usine-flutter/pubspec.yaml synchronisé."
