import { MD3LightTheme as PaperLightTheme, MD3DarkTheme as PaperDarkTheme, type MD3Theme } from 'react-native-paper';

import { galleryLight, galleryDark } from './theme/gallery';

export const colors = {
  primary: galleryLight.accent, primaryDark: '#71400C', primaryContainer: '#F3E2CA',
  secondary: galleryLight.secondary, secondaryDark: '#47423B', secondaryContainer: galleryLight.mutedSurface,
  accent: galleryLight.accent, background: galleryLight.background, surface: galleryLight.surface,
  surfaceVariant: galleryLight.mutedSurface, surfaceElevated: galleryLight.surface,
  outline: galleryLight.border, outlineVariant: galleryLight.border,
  error: '#B3261E', success: '#3A6945', warning: '#925515',
  textPrimary: galleryLight.text, textSecondary: galleryLight.secondary, textTertiary: '#746E65',
};

export const spacing = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
  xxl: 32,
};

export const radius = {
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
  full: 9999,
};

export const elevation = {
  card: 2,
  overlay: 8,
};

function makeTheme(base: MD3Theme, palette: typeof galleryLight) {
  const accentSurface = base.dark ? '#49351E' : colors.primaryContainer;
  return {
    ...base,
    roundness: 8,
    colors: {
      ...base.colors,
      primary: palette.accent, onPrimary: palette.onAccent,
      primaryContainer: accentSurface, onPrimaryContainer: palette.text,
      secondary: palette.secondary, onSecondary: palette.background,
      secondaryContainer: palette.mutedSurface, onSecondaryContainer: palette.text,
      tertiary: palette.accent, onTertiary: palette.onAccent,
      tertiaryContainer: accentSurface, onTertiaryContainer: palette.text,
      background: palette.background, onBackground: palette.text,
      surface: palette.surface, onSurface: palette.text,
      surfaceVariant: palette.mutedSurface, onSurfaceVariant: palette.secondary,
      outline: palette.secondary, outlineVariant: palette.border, surfaceTint: palette.accent,
      elevation: { level0: 'transparent', level1: palette.surface, level2: palette.surface,
        level3: palette.mutedSurface, level4: palette.mutedSurface, level5: palette.mutedSurface },
      // React Navigation also reads these tokens.
      card: palette.background, text: palette.text, border: palette.border, notification: palette.accent,
    },
    fonts: {
      ...base.fonts,
      titleLarge: { ...base.fonts.titleLarge, fontSize: 20, lineHeight: 26, fontWeight: '600' as const },
      titleMedium: { ...base.fonts.titleMedium, fontSize: 15, fontWeight: '600' as const },
      bodyLarge: { ...base.fonts.bodyLarge, fontSize: 14, lineHeight: 21 },
    },
  };
}

export const appTheme = makeTheme(PaperLightTheme, galleryLight);
export const appLightTheme = appTheme;
export const appDarkTheme = makeTheme(PaperDarkTheme, galleryDark);
export default appTheme;
