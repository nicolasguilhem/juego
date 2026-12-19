import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkContrast, contrastRatio, generateThemeDart, parseDesignTokens } from "../src/template/designTokens.ts";

const DEFAULT = JSON.parse(readFileSync(new URL("../template/flutter/design-tokens.default.json", import.meta.url), "utf8"));

test("contraste WCAG : valeurs de référence", () => {
  assert.equal(Math.round(contrastRatio("#000000", "#FFFFFF")), 21);
  assert.equal(contrastRatio("#777777", "#777777"), 1);
});

test("les jetons par défaut respectent le niveau AA dans les deux thèmes", () => {
  assert.deepEqual(checkContrast(parseDesignTokens(DEFAULT)), []);
});

test("des jetons au contraste insuffisant sont refusés", () => {
  assert.throws(() => parseDesignTokens({ ...DEFAULT, light: { ...DEFAULT.light, onPrimary: "#F0E442", primary: "#FFFFFF" } }), /Contraste/);
});

test("le thème généré contient la palette Okabe-Ito et des constantes pour les lints", () => {
  const dart = generateThemeDart(parseDesignTokens({ ...DEFAULT, buttonShape: "pill" }));
  assert.match(dart, /orange\(Color\(0xFFE69F00\), GameShape\.circle\)/);
  assert.match(dart, /const OutlinedBorder shape = StadiumBorder\(\);/);
  assert.match(dart, /primary: const Color\(0xFF0072B2\)/);
  assert.doesNotMatch(dart, /Image\.|dart:io/);
});
