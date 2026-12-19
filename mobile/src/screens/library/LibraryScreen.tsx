import React, { useState } from 'react';
import { View, Text, StyleSheet, ScrollView, TouchableOpacity } from 'react-native';
import { useNavigation } from '@react-navigation/native';
import { useAppMode } from '../../context/AppModeContext';
import { useT, type TranslationKey } from '../../i18n';
import { useGalleryPalette } from '../../theme/gallery';
import { Icon } from '../../components/ui';
import QuickMeterSheet from '../../components/metering/QuickMeterSheet';

type LibraryEntry = {
  key: string;
  icon: string;
  label: TranslationKey;
  target: string;
  scoped?: boolean;
};

const entries = {
  favorites: { key: 'favorites', icon: 'heart', label: 'library.favorites', target: 'Favorites', scoped: true },
  negatives: { key: 'negatives', icon: 'film', label: 'library.allNegatives', target: 'Negatives' },
  collections: { key: 'collections', icon: 'tags', label: 'library.collections', target: 'Collections', scoped: true },
  shotlog: { key: 'shotlog', icon: 'calendar', label: 'library.shotLog', target: 'ShotLog' },
  inventory: { key: 'inventory', icon: 'package', label: 'library.inventory', target: 'Inventory' },
  films: { key: 'films', icon: 'film', label: 'library.filmCatalog', target: 'Films' },
  equipment: { key: 'equipment', icon: 'camera', label: 'library.equipment', target: 'Equipment' },
  stats: { key: 'stats', icon: 'bar-chart-2', label: 'library.statistics', target: 'Stats', scoped: true },
  trash: { key: 'recentlyDeleted', icon: 'trash-2', label: 'library.recentlyDeleted', target: 'RecentlyDeleted', scoped: true },
  map: { key: 'map', icon: 'map', label: 'library.map', target: 'Map' },
} satisfies Record<string, LibraryEntry>;

type Group = { title: TranslationKey; rows: LibraryEntry[] };

const filmGroups: Group[] = [
  { title: 'library.browse', rows: [entries.favorites, entries.negatives, entries.collections] },
  { title: 'library.shooting', rows: [entries.shotlog, entries.inventory] },
  { title: 'library.resources', rows: [entries.films, entries.equipment, entries.stats, entries.trash] },
];
const digitalGroups: Group[] = [
  { title: 'library.browse', rows: [entries.favorites, entries.map] },
  { title: 'library.resources', rows: [entries.stats, entries.trash] },
];

export default function LibraryScreen() {
  const palette = useGalleryPalette();
  const navigation = useNavigation<any>();
  const { mode } = useAppMode();
  const t = useT();
  const [showLoadedPicker, setShowLoadedPicker] = useState(false);

  function open(entry: LibraryEntry) {
    if (entry.key === 'shotlog') setShowLoadedPicker(true);
    else navigation.navigate(entry.target, entry.scoped ? { mode } : undefined);
  }

  return (
    <View style={{ flex: 1, backgroundColor: palette.background }}>
      <ScrollView contentContainerStyle={styles.content}>
        {(mode === 'digital' ? digitalGroups : filmGroups).map(group => (
          <View key={group.title}>
            <Text accessibilityRole="header" style={[styles.heading, { color: palette.secondary }]}>{t(group.title)}</Text>
            <View style={[styles.group, { borderColor: palette.border, backgroundColor: palette.surface }]}>
              {group.rows.map((entry, index) => (
                <TouchableOpacity key={entry.key} testID={`entry-${entry.key}`} accessibilityRole="button"
                  onPress={() => open(entry)} style={[styles.row, index > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderColor: palette.border }]}>
                  <Icon name={entry.icon} size={19} color={palette.secondary} />
                  <Text style={[styles.label, { color: palette.text }]}>{t(entry.label)}</Text>
                  <Icon name="chevron-right" size={16} color={palette.secondary} />
                </TouchableOpacity>
              ))}
            </View>
          </View>
        ))}
      </ScrollView>
      <QuickMeterSheet visible={showLoadedPicker && mode === 'film'} onClose={() => setShowLoadedPicker(false)}
        onSelectItem={(item, filmName) => navigation.navigate('ShotLog', { itemId: item.id, filmName })} />
    </View>
  );
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: 16, paddingTop: 8, paddingBottom: 24, gap: 20 },
  heading: { fontSize: 13, fontWeight: '600', marginBottom: 7 },
  group: { borderRadius: 9, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 13 },
  row: { flexDirection: 'row', gap: 13, minHeight: 48, paddingVertical: 10, alignItems: 'center' },
  label: { flex: 1, fontSize: 14 },
});
