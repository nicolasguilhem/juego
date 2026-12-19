import 'package:material_ui/material_ui.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import 'ui/app.dart';

/// Point d'entrée. Fichier verrouillé par juego.
void main() {
  runApp(const ProviderScope(child: GameApp()));
}
