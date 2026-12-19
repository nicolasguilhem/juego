/// Isole tout stockage futur des réglages (architecture-technique.md, section 11).
/// Les méthodes sont ajoutées selon les besoins du jeu.
abstract interface class SettingsRepository {}

/// Seule implémentation de la v1 : tout vit en mémoire.
class InMemorySettingsRepository implements SettingsRepository {}
