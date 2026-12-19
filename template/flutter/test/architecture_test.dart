import 'dart:io';

import 'package:flutter_test/flutter_test.dart';

/// Vérifications d'architecture (architecture-technique.md, section 12).
/// Fichier verrouillé par l'usine.
void main() {
  List<File> dartFiles(String dir) {
    final directory = Directory(dir);
    if (!directory.existsSync()) return const [];
    return directory
        .listSync(recursive: true)
        .whereType<File>()
        .where((file) => file.path.endsWith('.dart'))
        .toList();
  }

  final importPattern = RegExp(
    r'''^\s*(?:import|export)\s+['"]([^'"]+)['"]''',
    multiLine: true,
  );

  Iterable<String> importsOf(File file) => importPattern
      .allMatches(file.readAsStringSync())
      .map((match) => match.group(1)!);

  test('lib/core est du Dart pur, sans Flutter ni dépendance externe', () {
    for (final file in dartFiles('lib/core')) {
      for (final target in importsOf(file)) {
        expect(
          target.startsWith('package:') && !target.contains('/core/'),
          isFalse,
          reason: '${file.path} importe $target',
        );
        expect(
          target == 'dart:io' || target == 'dart:ui',
          isFalse,
          reason: '${file.path} importe $target',
        );
      }
    }
  });

  test('aucun accès réseau ni entrée-sortie dans lib/', () {
    const forbidden = [
      'dart:io',
      'dart:ffi',
      'dart:isolate',
      'package:http',
      'package:dio',
      'package:web_socket',
    ];
    for (final file in dartFiles('lib')) {
      for (final target in importsOf(file)) {
        expect(
          forbidden.any(target.startsWith),
          isFalse,
          reason: '${file.path} importe $target',
        );
      }
    }
  });
}
