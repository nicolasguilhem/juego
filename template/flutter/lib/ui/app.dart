import 'package:material_ui/material_ui.dart';

import '../l10n/app_localizations.dart';
import 'screens/home_screen.dart';
import 'theme/app_theme.dart';

/// Racine de l'application. Les écrans sont ajoutés par les étapes 5 à 7 du plan.
class GameApp extends StatelessWidget {
  const GameApp({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      onGenerateTitle: (context) => AppLocalizations.of(context).appTitle,
      theme: buildLightTheme(),
      darkTheme: buildDarkTheme(),
      themeMode: ThemeMode.system,
      locale: const Locale('fr'),
      supportedLocales: AppLocalizations.supportedLocales,
      localizationsDelegates: AppLocalizations.localizationsDelegates,
      home: const HomeScreen(),
    );
  }
}
