# syntax=docker/dockerfile:1
# Construit un SDK Flutter figé et un cache pub pré-rempli, puis les livre en
# surcouche (FROM scratch) sur la charge de travail de la sandbox.
FROM debian:trixie-slim AS build
ARG FLUTTER_VERSION
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git unzip xz-utils \
 && rm -rf /var/lib/apt/lists/*

ENV PUB_CACHE=/opt/pub-cache \
    PATH=/opt/flutter/bin:$PATH \
    FLUTTER_SUPPRESS_ANALYTICS=true \
    CI=true

RUN git clone --depth 1 --branch "${FLUTTER_VERSION}" https://github.com/flutter/flutter.git /opt/flutter \
 && flutter config --no-analytics --no-cli-animations \
 && dart --disable-analytics \
 && flutter precache --universal

# Projet d'amorçage : télécharge exactement les paquets autorisés et les
# artefacts nécessaires à `flutter analyze` et `flutter test`.
COPY pubspec.yaml /warmup/pubspec.yaml
RUN mkdir -p /warmup/lib /warmup/test \
 && cd /warmup \
 && sed -i 's/__PACKAGE__/warmup/' pubspec.yaml \
 && printf "void main() {}\n" > lib/main.dart \
 && printf "import 'package:flutter_test/flutter_test.dart';\n\nvoid main() {\n  test('amorçage', () => expect(1 + 1, 2));\n}\n" > test/warmup_test.dart \
 && flutter pub get \
 && flutter analyze --no-pub \
 && flutter test --no-pub --coverage \
 && rm -rf /warmup

RUN mkdir -p /out/usr/local/bin /out/etc/profile.d \
 && for t in flutter dart; do \
      printf '#!/bin/sh\nexport PUB_CACHE="${PUB_CACHE:-/opt/pub-cache}"\nexec /opt/flutter/bin/%s "$@"\n' "$t" > "/out/usr/local/bin/$t"; \
      chmod 755 "/out/usr/local/bin/$t"; \
    done \
 && printf '[safe]\n\tdirectory = *\n' > /out/etc/gitconfig \
 && printf 'export PUB_CACHE=/opt/pub-cache\nexport FLUTTER_SUPPRESS_ANALYTICS=true\nexport CI=true\nexport PATH=/opt/flutter/bin:$PATH\n' > /out/etc/profile.d/usine-flutter.sh \
 && chmod -R a+rwX /opt/flutter /opt/pub-cache

FROM scratch
COPY --from=build /opt/flutter /opt/flutter
COPY --from=build /opt/pub-cache /opt/pub-cache
COPY --from=build /out/ /
