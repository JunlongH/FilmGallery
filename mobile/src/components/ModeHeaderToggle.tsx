import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useTheme } from 'react-native-paper';
import { useAppMode } from '../context/AppModeContext';
import { useT } from '../i18n';
import { Icon } from './ui';
import { useGalleryPalette } from '../theme/gallery';

export default function ModeHeaderToggle({ labelled = false }: { labelled?: boolean }) {
  const { mode, setMode, hydrated } = useAppMode();
  const theme = useTheme();
  const gallery = useGalleryPalette();
  const t = useT();

  const renderButton = (
    value: 'film' | 'digital',
    icon: string,
    label: string,
  ) => {
    const active = mode === value;
    return (
      <TouchableOpacity
        key={value}
        onPress={() => setMode(value)}
        disabled={!hydrated}
        accessibilityLabel={label}
        accessibilityRole="button"
        accessibilityState={{ selected: active }}
        hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
        style={[
          labelled ? styles.labelledSegment : styles.segment,
          active && { backgroundColor: labelled ? gallery.accent : theme.colors.primaryContainer },
        ]}
      >
        {labelled ? <Text numberOfLines={1} style={[styles.label, { color: active ? gallery.onAccent : gallery.text }]}>{label}</Text> : <Icon
          name={icon}
          size={17}
          color={active ? theme.colors.primary : theme.colors.onSurfaceVariant}
        />}
      </TouchableOpacity>
    );
  };

  return (
    <View style={[styles.container, labelled && styles.labelledContainer, { backgroundColor: labelled ? gallery.mutedSurface : theme.colors.surfaceVariant }]}>
      {renderButton('film', 'film', t('digital.modeFilm'))}
      {renderButton('digital', 'camera', t('digital.modeDigital'))}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    alignItems: 'center',
    height: 32,
    borderRadius: 16,
    padding: 2,
    marginRight: 6,
  },
  segment: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  labelledContainer: { height: undefined, minHeight: 36, borderRadius: 10, marginRight: 0 },
  labelledSegment: { minWidth: 55, minHeight: 32, paddingHorizontal: 8, paddingVertical: 4, alignItems: 'center', justifyContent: 'center', borderRadius: 8 },
  label: { fontWeight: '600', fontSize: 14 },
});
