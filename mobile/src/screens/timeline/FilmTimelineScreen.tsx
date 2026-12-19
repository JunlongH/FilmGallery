import React, { useContext, useMemo, useState } from 'react';
import { View, SectionList, StyleSheet, RefreshControl, TouchableOpacity } from 'react-native';
import { ActivityIndicator, Button, Menu, Text } from 'react-native-paper';
import CachedImage from '../../components/CachedImage';
import { ApiContext } from '../../context/ApiContext';
import { api } from '../../api/client';
import { parseLocalDate, toISODateString } from '../../utils/date';
import { getRollCoverUrl, type RollCoverSource } from '../../utils/urls';
import { Icon } from '../../components/ui';
import { useApiQuery } from '../../hooks/useApiQuery';
import { getLanguage, useT } from '../../i18n';
import { useGalleryPalette } from '../../theme/gallery';
import QuickMeterSheet from '../../components/metering/QuickMeterSheet';

interface TimelineRoll extends RollCoverSource {
  id: number; title?: string; camera?: string; display_camera?: string; film_name_joined?: string; film_type?: string;
  start_date?: string; startDate?: string; end_date?: string; endDate?: string; shot_date?: string;
  created_at?: string; createdAt?: string; date?: string; photo_count?: number; photos?: unknown[];
}

export function datedFilmRolls(rolls: TimelineRoll[]) {
  return rolls.map(roll => {
    const end = parseLocalDate(roll.end_date || roll.endDate);
    const start = parseLocalDate(roll.start_date || roll.startDate) || parseLocalDate(roll.shot_date)
      || end || parseLocalDate(roll.date) || parseLocalDate(roll.created_at || roll.createdAt);
    return { roll, start, end };
  }).sort((a, b) => (b.start?.getTime() ?? -Infinity) - (a.start?.getTime() ?? -Infinity) || b.roll.id - a.roll.id);
}

export default function FilmTimelineScreen({ navigation }: any) {
  const palette = useGalleryPalette();
  const { baseUrl } = useContext(ApiContext);
  const t = useT();
  const locale = getLanguage() === 'zh' ? 'zh-CN' : 'en';
  const [selectedYear, setSelectedYear] = useState<number | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [showShotPicker, setShowShotPicker] = useState(false);
  const query = useApiQuery<TimelineRoll[]>(baseUrl ? `rolls@${baseUrl}` : null, () => api.http.get('/api/rolls'));
  const rows = useMemo(() => datedFilmRolls(query.data || []), [query.data]);
  const years = useMemo(() => {
    const values = new Set<number>();
    for (const { start, end } of rows) {
      if (start) values.add(start.getFullYear());
      if (end) values.add(end.getFullYear());
    }
    return Array.from(values).sort((a, b) => b - a);
  }, [rows]);
  const year = selectedYear && years.includes(selectedYear) ? selectedYear : null;
  const sections = useMemo(() => {
    const groups = new Map<string, typeof rows>();
    for (const entry of rows) {
      const { start, end } = entry;
      if (year && start?.getFullYear() !== year && end?.getFullYear() !== year) continue;
      const date = year && start?.getFullYear() !== year ? end : start;
      const key = date ? toISODateString(date).slice(0, 7) : '';
      const group = groups.get(key);
      if (group) group.push(entry);
      else groups.set(key, [entry]);
    }
    const formatter = new Intl.DateTimeFormat(locale, { year: year ? undefined : 'numeric', month: 'long' });
    return Array.from(groups).sort(([a], [b]) => b.localeCompare(a)).map(([key, data]) => ({
      key, title: key ? formatter.format(parseLocalDate(key + '-01')!) : t('timeline.unknownMonth'), data,
    }));
  }, [rows, year, locale, t]);
  function chooseYear(value: number | null) {
    setSelectedYear(value);
    setMenuOpen(false);
  }
  return (
    <View style={[styles.container, { backgroundColor: palette.background }]}>
      <View style={[styles.toolbar, { borderBottomColor: palette.border }]}>
        <Menu visible={menuOpen} onDismiss={() => setMenuOpen(false)} anchor={
          <TouchableOpacity accessibilityRole="button" accessibilityState={{ expanded: menuOpen }} onPress={() => setMenuOpen(true)} style={styles.action}>
            <Icon name="calendar" size={16} color={palette.secondary} />
            <Text style={{ color: palette.text }}>{year || t('common.all')}</Text>
            <Icon name="chevron-down" size={14} color={palette.secondary} />
          </TouchableOpacity>
        }>
          <Menu.Item title={t('common.all')} onPress={() => chooseYear(null)} />
          {years.map(value => <Menu.Item key={value} title={String(value)} onPress={() => chooseYear(value)} />)}
        </Menu>
        <TouchableOpacity style={styles.action} accessibilityRole="button" accessibilityLabel={t('home.logShot')} onPress={() => setShowShotPicker(true)}>
          <Icon name="camera" size={18} color={palette.accent} />
          <Text style={{ color: palette.accent }}>{t('shootBar.shoot')}</Text>
        </TouchableOpacity>
      </View>
      <SectionList sections={sections} keyExtractor={item => String(item.roll.id)}
        stickySectionHeadersEnabled={false} contentContainerStyle={styles.list}
        refreshControl={<RefreshControl refreshing={query.refreshing} onRefresh={query.refresh} tintColor={palette.accent} colors={[palette.accent]} />}
        ListEmptyComponent={<View style={styles.state}>
          {query.loading && baseUrl ? <ActivityIndicator color={palette.accent} /> : <>
            <Icon name={query.error || !baseUrl ? 'wifi-off' : 'film'} size={36} color={palette.secondary} />
            <Text style={[styles.title, { color: palette.text }]}>{t(query.error || !baseUrl ? 'home.error' : 'home.emptyTitle')}</Text>
            {baseUrl ? <Button onPress={query.refresh}>{t('common.retry')}</Button> : <Button onPress={() => navigation.navigate('Settings')}>{t('gallery.serverSettings')}</Button>}
          </>}
        </View>}
        renderSectionHeader={({ section }) => <View style={styles.section}>
          <Text accessibilityRole="header" style={[styles.month, { color: palette.text }]}>{section.title}</Text>
          <Text style={[styles.meta, { color: palette.secondary }]}>{t('common.rollsCount', { count: section.data.length })}</Text>
        </View>}
        renderItem={({ item: { roll, start, end } }) => {
          const title = roll.title || t('home.rollFallback', { id: roll.id });
          const cover = getRollCoverUrl(baseUrl, roll);
          const count = roll.photo_count ?? roll.photos?.length;
          const dates = [start, end].filter((day): day is Date => day !== null).map(toISODateString);
          return <TouchableOpacity accessibilityRole="button" activeOpacity={0.85} style={styles.roll}
            onPress={() => navigation.navigate('RollDetail', { rollId: roll.id, rollName: title })}>
            <View style={[styles.cover, { backgroundColor: palette.mutedSurface }]}>
              {cover ? <CachedImage uri={cover} style={StyleSheet.absoluteFill} contentFit="cover" /> : <Icon name="film" color={palette.secondary} size={30} />}
            </View>
            <View style={styles.caption}>
              <Text style={[styles.title, { flex: 1, color: palette.text }]} numberOfLines={2}>{title}</Text>
              {count != null && <Text style={[styles.meta, { color: palette.secondary }]}>{t('common.photosCount', { count })}</Text>}
            </View>
            <Text numberOfLines={2} style={[styles.meta, { color: palette.secondary }]}>
              {[roll.display_camera || roll.camera, roll.film_name_joined || roll.film_type, [...new Set(dates)].join(' – ')].filter(Boolean).join(' · ')}
            </Text>
          </TouchableOpacity>;
        }} />
      <QuickMeterSheet visible={showShotPicker} onClose={() => setShowShotPicker(false)} />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  toolbar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 12, borderBottomWidth: StyleSheet.hairlineWidth },
  action: { minHeight: 44, paddingHorizontal: 5, flexDirection: 'row', alignItems: 'center', gap: 7 },
  list: { flexGrow: 1, paddingHorizontal: 16, paddingBottom: 24 },
  section: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', paddingTop: 15, paddingBottom: 9 },
  month: { fontSize: 16, fontWeight: '600' },
  roll: { paddingBottom: 17 },
  cover: { width: '100%', aspectRatio: 1.95, alignItems: 'center', justifyContent: 'center', overflow: 'hidden', borderRadius: 5 },
  caption: { flexDirection: 'row', alignItems: 'baseline', gap: 8, marginTop: 8, marginBottom: 2 },
  title: { fontSize: 15, fontWeight: '600' },
  meta: { fontSize: 12, lineHeight: 17 },
  state: { flex: 1, justifyContent: 'center', alignItems: 'center', gap: 10, padding: 24 },
});
