import 'package:material_ui/material_ui.dart';

import '../../l10n/app_localizations.dart';

/// Écran provisoire, remplacé par le menu principal à l'étape 7 du plan.
class HomeScreen extends StatelessWidget {
  const HomeScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    return Scaffold(
      body: Center(
        child: Text(l10n.workInProgress, textAlign: TextAlign.center),
      ),
    );
  }
}
