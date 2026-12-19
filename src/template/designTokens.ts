import { z } from "zod";

const hex = z.string().regex(/^#[0-9A-Fa-f]{6}$/, "couleur au format #RRGGBB");
const schemeSchema = z.object({ primary: hex, onPrimary: hex, surface: hex, onSurface: hex });

export const designTokensSchema = z.object({
  schemaVersion: z.literal(1),
  mood: z.string().max(40),
  buttonShape: z.enum(["pill", "rounded", "square"]),
  radius: z.number().min(0).max(40),
  spacing: z.number().min(4).max(24),
  animationMs: z.number().int().min(0).max(600),
  light: schemeSchema,
  dark: schemeSchema,
});

export type DesignTokens = z.infer<typeof designTokensSchema>;

/** Palette de référence Okabe-Ito et formes associées (architecture-technique.md, section 9). */
export const OKABE_ITO = [
  { id: "orange", hex: "#E69F00", shape: "circle", label: "orange", shapeLabel: "cercle" },
  { id: "skyBlue", hex: "#56B4E9", shape: "square", label: "bleu ciel", shapeLabel: "carré" },
  { id: "green", hex: "#009E73", shape: "triangle", label: "vert", shapeLabel: "triangle" },
  { id: "yellow", hex: "#F0E442", shape: "diamond", label: "jaune", shapeLabel: "losange" },
  { id: "blue", hex: "#0072B2", shape: "star", label: "bleu", shapeLabel: "étoile" },
  { id: "vermilion", hex: "#D55E00", shape: "cross", label: "vermillon", shapeLabel: "croix" },
  { id: "purple", hex: "#CC79A7", shape: "hexagon", label: "violet", shapeLabel: "hexagone" },
  { id: "gray", hex: "#999999", shape: "heart", label: "gris", shapeLabel: "cœur" },
] as const;

function channel(value: number): number {
  const c = value / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(color: string): number {
  const n = Number.parseInt(color.slice(1), 16);
  const r = (n >> 16) & 0xff;
  const g = (n >> 8) & 0xff;
  const b = n & 0xff;
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

/** Rapport de contraste WCAG 2.x entre deux couleurs. */
export function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const [hi, lo] = la > lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

export interface ContrastIssue {
  theme: "light" | "dark";
  pair: string;
  ratio: number;
}

/** Vérifie le niveau AA (4,5:1) pour le texte sur les couleurs principales des deux thèmes. */
export function checkContrast(tokens: DesignTokens, minimum = 4.5): ContrastIssue[] {
  const issues: ContrastIssue[] = [];
  for (const theme of ["light", "dark"] as const) {
    const s = tokens[theme];
    for (const [pair, fg, bg] of [
      ["onPrimary/primary", s.onPrimary, s.primary],
      ["onSurface/surface", s.onSurface, s.surface],
    ] as const) {
      const ratio = contrastRatio(fg, bg);
      if (ratio < minimum) issues.push({ theme, pair, ratio: Math.round(ratio * 100) / 100 });
    }
  }
  return issues;
}

export function parseDesignTokens(raw: unknown): DesignTokens {
  const tokens = designTokensSchema.parse(raw);
  const issues = checkContrast(tokens);
  if (issues.length > 0) {
    throw new Error(`Contraste insuffisant : ${issues.map((i) => `${i.theme} ${i.pair} = ${i.ratio}:1`).join(", ")}`);
  }
  return tokens;
}

function dartColor(color: string): string {
  return `Color(0xFF${color.slice(1).toUpperCase()})`;
}

/** Déclaration Dart de la forme des boutons (const quand c'est possible, pour les lints). */
function shapeDeclaration(tokens: DesignTokens): string {
  switch (tokens.buttonShape) {
    case "pill":
      return "const OutlinedBorder shape = StadiumBorder();";
    case "square":
      return "const OutlinedBorder shape = RoundedRectangleBorder();";
    case "rounded":
      return "final OutlinedBorder shape = RoundedRectangleBorder(borderRadius: BorderRadius.circular(AppTokens.radius));";
  }
}

/** Génère lib/ui/theme/app_theme.dart, fichier verrouillé : le thème vient toujours des jetons validés. */
export function generateThemeDart(tokens: DesignTokens): string {
  const palette = OKABE_ITO.map(
    (c) => `  ${c.id}(${dartColor(c.hex)}, GameShape.${c.shape})`,
  ).join(",\n");
  return `// Fichier généré par l'usine à partir de design-tokens.json. Verrouillé : ne pas modifier.
import 'package:material_ui/material_ui.dart';

/// Jetons de design de l'application.
abstract final class AppTokens {
  static const double radius = ${tokens.radius.toFixed(1)};
  static const double spacing = ${tokens.spacing.toFixed(1)};
  static const Duration animation = Duration(milliseconds: ${tokens.animationMs});
  static const double minTouchTarget = 48;
}

/// Formes associées aux couleurs de jeu : la couleur n'est jamais seule.
enum GameShape { circle, square, triangle, diamond, star, cross, hexagon, heart }

/// Palette accessible Okabe-Ito, dans l'ordre de priorité de l'architecture.
enum GamePalette {
${palette};

  const GamePalette(this.color, this.shape);

  final Color color;
  final GameShape shape;
}

ThemeData buildLightTheme() => _buildTheme(
      Brightness.light,
      primary: const ${dartColor(tokens.light.primary)},
      onPrimary: const ${dartColor(tokens.light.onPrimary)},
      surface: const ${dartColor(tokens.light.surface)},
      onSurface: const ${dartColor(tokens.light.onSurface)},
    );

ThemeData buildDarkTheme() => _buildTheme(
      Brightness.dark,
      primary: const ${dartColor(tokens.dark.primary)},
      onPrimary: const ${dartColor(tokens.dark.onPrimary)},
      surface: const ${dartColor(tokens.dark.surface)},
      onSurface: const ${dartColor(tokens.dark.onSurface)},
    );

ThemeData _buildTheme(
  Brightness brightness, {
  required Color primary,
  required Color onPrimary,
  required Color surface,
  required Color onSurface,
}) {
  final scheme = ColorScheme.fromSeed(
    seedColor: primary,
    brightness: brightness,
  ).copyWith(
    primary: primary,
    onPrimary: onPrimary,
    surface: surface,
    onSurface: onSurface,
  );
  ${shapeDeclaration(tokens)}
  const minimumSize = Size(AppTokens.minTouchTarget, AppTokens.minTouchTarget);
  return ThemeData(
    useMaterial3: true,
    brightness: brightness,
    colorScheme: scheme,
    scaffoldBackgroundColor: surface,
    materialTapTargetSize: MaterialTapTargetSize.padded,
    filledButtonTheme: FilledButtonThemeData(
      style: FilledButton.styleFrom(minimumSize: minimumSize, shape: shape),
    ),
    outlinedButtonTheme: OutlinedButtonThemeData(
      style: OutlinedButton.styleFrom(minimumSize: minimumSize, shape: shape),
    ),
    textButtonTheme: TextButtonThemeData(
      style: TextButton.styleFrom(minimumSize: minimumSize, shape: shape),
    ),
  );
}
`;
}
