import React, { useMemo } from 'react';
import { FlatList, StyleSheet, View } from 'react-native';
import { IconButton, Text, useTheme } from 'react-native-paper';
import { useT } from '../../i18n';
import { radius, spacing } from '../../theme';

interface HistoryEntry {
  _id?: string;
  date: string;
  shot_time?: string;
  count: number;
  iso?: number;
  lens?: string;
  focal_length?: number;
  aperture?: number;
  shutter_speed?: string;
  country?: string;
  city?: string;
  detail_location?: string;
  latitude?: number | string;
  longitude?: number | string;
  caption?: string;
}

interface Props {
  entries: HistoryEntry[];
  disabled: boolean;
  onRemove: (index: number) => void;
}

function timeOf(entry: HistoryEntry) {
  return (entry.shot_time ?? '').replace(/^(\d):/, '0$1:');
}

export default function ShotHistoryList({ entries, disabled, onRemove }: Props) {
  const theme = useTheme();
  const t = useT();
  const rows = useMemo(() => {
    const ordered = entries.map((entry, index) => ({ entry, index })).sort((a, b) =>
      a.entry.date.localeCompare(b.entry.date) || timeOf(a.entry).localeCompare(timeOf(b.entry)) || a.index - b.index
    );
    let count = 0;
    return ordered.map(row => {
      const first = count + 1;
      count += row.entry.count;
      return { ...row, frames: first === count ? String(first) : `${first}–${count}` };
    }).reverse();
  }, [entries]);
  return (
    <FlatList
      data={rows}
      testID="shot-log-history"
      keyExtractor={({ entry, index }) => entry._id || `${entry.date}-${index}`}
      contentContainerStyle={styles.list}
      ListEmptyComponent={<Text style={{ color: theme.colors.onSurfaceVariant }}>{t('shot.empty')}</Text>}
      renderItem={({ item: { entry, index, frames } }) => {
        const exposure = [
          entry.aperture != null ? `f/${entry.aperture}` : '',
          entry.shutter_speed ? `${entry.shutter_speed.replace(/\s*["″s]$/i, '')} s` : '',
          entry.focal_length != null ? `${entry.focal_length} mm` : '',
          Number(entry.iso) > 0 ? `ISO ${entry.iso}` : '',
        ].filter(Boolean).join(' · ');
        const place = [entry.country, entry.city, entry.detail_location].filter(Boolean).join(' / ');
        const hasCoordinates = entry.latitude != null && entry.longitude != null
          && Number.isFinite(Number(entry.latitude)) && Number.isFinite(Number(entry.longitude));
        return (
          <View style={[styles.entry, { backgroundColor: theme.colors.surface, borderColor: theme.colors.outlineVariant }]}>
            <View style={styles.body}>
              <Text style={styles.frame}>{t('roll.frame', { frame: frames })}</Text>
              <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }}>{[entry.date, entry.shot_time].filter(Boolean).join(' · ')}</Text>
              {!!exposure && <Text variant="bodyMedium">{exposure}</Text>}
              {!!entry.lens && <Text variant="bodySmall">{entry.lens}</Text>}
              {!!place && <Text variant="bodySmall">{place}</Text>}
              {hasCoordinates && <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }}>
                {Number(entry.latitude).toFixed(5)}, {Number(entry.longitude).toFixed(5)}
              </Text>}
              {!!entry.caption && <Text variant="bodyMedium">{entry.caption}</Text>}
            </View>
            <IconButton icon="delete-outline" iconColor={theme.colors.error} disabled={disabled}
              accessibilityLabel={t('shot.deleteEntryLabel', { date: entry.date, time: entry.shot_time ?? '' })}
              onPress={() => onRemove(index)} />
          </View>
        );
      }}
    />
  );
}

const styles = StyleSheet.create({
  list: { padding: spacing.lg, gap: spacing.sm },
  frame: { fontFamily: 'serif', fontSize: 17 },
  entry: { borderWidth: StyleSheet.hairlineWidth, padding: spacing.md, borderRadius: radius.md, flexDirection: 'row', alignItems: 'flex-start' },
  body: { flex: 1, gap: spacing.xs },
});
