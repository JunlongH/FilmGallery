import React, { useContext, useLayoutEffect } from 'react';
import { ScrollView, StyleSheet, View, Text, TouchableOpacity, RefreshControl } from 'react-native';
import { ActivityIndicator, Button } from 'react-native-paper';
import { Icon } from '../../components/ui';
import { ApiContext } from '../../context/ApiContext';
import { useApiQuery } from '../../hooks/useApiQuery';
import { useLibraryMode } from '../../hooks/useLibraryMode';
import { useT, getLanguage } from '../../i18n';
import { useGalleryPalette } from '../../theme/gallery';
import { fetchLibraryStats, lastSixMonths, type RankedCount } from './statsData';

function amount(value: number | undefined) {
  return value == null ? '—' : '¥' + Number(value.toFixed(2)).toLocaleString(getLanguage() === 'zh' ? 'zh-CN' : 'en');
}

function Metric({ label, value }: { label: string; value?: number }) {
  const palette = useGalleryPalette();
  return <View style={styles.metric}>
    <Text style={[styles.number, { color: palette.text }]}>{value?.toLocaleString() ?? '—'}</Text>
    <Text style={[styles.caption, { color: palette.secondary }]}>{label}</Text>
  </View>;
}

function Ledger({ title, rows, empty }: { title: string; rows: { label: string; value: string }[]; empty?: string }) {
  const palette = useGalleryPalette();
  return <View style={styles.section}>
    <Text accessibilityRole="header" style={[styles.heading, { color: palette.text }]}>{title}</Text>
    {rows.map(row => <View key={row.label} style={[styles.ledgerRow, { borderColor: palette.border }]}>
      <Text style={[styles.rowLabel, { color: palette.secondary }]}>{row.label}</Text>
      <Text style={[styles.rowValue, { color: palette.text }]}>{row.value}</Text>
    </View>)}
    {!rows.length && empty && <Text style={[styles.caption, { color: palette.secondary }]}>{empty}</Text>}
  </View>;
}

export default function StatsScreen({ navigation }: any) {
  const palette = useGalleryPalette();
  const t = useT();
  const { baseUrl } = useContext(ApiContext);
  const mode = useLibraryMode();
  const query = useApiQuery(baseUrl ? `stats@${baseUrl}#${mode}` : null, () => fetchLibraryStats(mode));
  const { data, refresh } = query;
  useLayoutEffect(() => {
    navigation.setOptions({ headerRight: () => <TouchableOpacity style={styles.refresh} onPress={refresh}
      accessibilityRole="button" accessibilityLabel={t('common.refresh')}>
      <Icon name="refresh-cw" size={18} color={palette.secondary} />
    </TouchableOpacity> });
  }, [navigation, refresh, palette, t]);

  if (!data) return <View style={[styles.state, { backgroundColor: palette.background }]}>
    {query.loading && baseUrl ? <ActivityIndicator color={palette.accent} /> : <>
      <Text style={{ color: palette.secondary }}>{t('stats.loadFailed')}</Text>
      <Button onPress={baseUrl ? refresh : () => navigation.navigate('Settings')}>{t(baseUrl ? 'common.retry' : 'gallery.serverSettings')}</Button>
    </>}
  </View>;

  const digital = mode === 'digital';
  const activity = lastSixMonths(data.activity);
  const peak = Math.max(1, ...activity.map(month => month.count));
  const monthFormatter = new Intl.DateTimeFormat(getLanguage() === 'zh' ? 'zh-CN' : 'en', { month: 'short' });
  const photoRows = (rows?: RankedCount[]) => (rows ?? []).slice(0, 5).map(row => ({
    label: row.name, value: t('common.photosCount', { count: row.count }),
  }));
  const costs = data.costs?.summary;
  const currencyRows = (data.costs?.byCurrency || []).filter(row => row.purchase || row.develop);
  return <ScrollView style={{ backgroundColor: palette.background }} contentContainerStyle={styles.content}
    refreshControl={<RefreshControl refreshing={query.refreshing} onRefresh={refresh} tintColor={palette.accent} colors={[palette.accent]} />}>
    <Text style={[styles.caption, { color: palette.secondary }]}>{t(digital ? 'digital.modeDigital' : 'digital.modeFilm')}</Text>
    {query.refreshError && <Text style={[styles.caption, { color: palette.secondary }]}>{t('gallery.refreshFailed')}</Text>}
    <View style={[styles.metrics, { borderColor: palette.border }]}>
      {digital ? <>
        <Metric label={t('stats.totalPhotos')} value={data.overview.total_digital_photos} />
        <Metric label={t('stats.albumCount')} value={data.albumCount} />
      </> : <>
        <Metric label={t('stats.totalRolls')} value={data.overview.total_rolls} />
        <Metric label={t('stats.totalPhotos')} value={data.overview.total_photos} />
      </>}
    </View>
    <View style={styles.section}>
      <Text accessibilityRole="header" style={[styles.heading, { color: palette.text }]}>{t('stats.activity')}</Text>
      <View style={styles.chart}>
        {activity.map(({ month, count }) => {
          const date = new Date(Number(month.slice(0, 4)), Number(month.slice(5)) - 1, 1);
          const label = monthFormatter.format(date);
          return <View key={month} style={styles.column} accessible accessibilityLabel={month + ', ' + t(digital ? 'common.photosCount' : 'common.rollsCount', { count })}>
            <View style={styles.barTrack}>
              <Text style={[styles.chartText, { color: palette.text }]}>{count}</Text>
              <View style={[styles.bar, { height: count ? Math.max(2, Math.round(count / peak * 68)) : 1, backgroundColor: count ? palette.accent : palette.border }]} />
            </View>
            <Text numberOfLines={1} style={[styles.chartText, { color: palette.secondary }]}>{label}</Text>
          </View>;
        })}
      </View>
    </View>
    {!digital && <>
      <Ledger title={t('stats.totalSpending')} rows={[
        { label: t('stats.purchase'), value: amount(costs?.total_purchase) },
        { label: t('stats.develop'), value: amount(costs?.total_develop) },
        { label: t('stats.totalSpending'), value: amount(data.overview.total_cost) },
        { label: t('stats.avgPerRoll'), value: amount(costs?.roll_count ? (costs.total_purchase + costs.total_develop) / costs.roll_count : undefined) },
      ]} />
      {currencyRows.some(row => row.currency !== 'CNY') &&
        <Ledger title={t('stats.spendingByCurrency')} rows={currencyRows.map(row => ({ label: row.currency || t('stats.currencyUnspecified'), value: Number((row.purchase + row.develop).toFixed(2)).toLocaleString() }))} />}
      <Ledger title={t('stats.topFilms')} rows={photoRows(data.gear.films)} empty={t('stats.noFilmData')} />
    </>}
    <Ledger title={t('stats.topCameras')} rows={photoRows(data.gear.cameras)} empty={t('stats.noCameraData')} />
    {digital && <Ledger title={t('stats.topLenses')} rows={photoRows(data.gear.lenses)} empty={t('stats.noLensData')} />}
    {!digital && <Ledger title={t('stats.inventory')} rows={[
      { label: t('stats.inStock'), value: data.inventory?.value?.total_count?.toLocaleString() ?? '—' },
      { label: t('stats.inventoryValue'), value: amount(data.inventory?.value?.total_value) },
    ]} />}
  </ScrollView>;
}

const styles = StyleSheet.create({
  state: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 8 },
  content: { paddingHorizontal: 18, paddingTop: 8, paddingBottom: 26 },
  refresh: { minHeight: 44, minWidth: 44, alignItems: 'center', justifyContent: 'center' },
  metrics: { flexDirection: 'row', gap: 12, borderBottomWidth: StyleSheet.hairlineWidth, paddingVertical: 12 },
  metric: { flex: 1, gap: 2 },
  number: { fontSize: 29, fontWeight: '500', fontVariant: ['tabular-nums'] },
  caption: { fontSize: 12, lineHeight: 18 },
  section: { marginTop: 20 },
  heading: { fontSize: 16, fontWeight: '600', marginBottom: 7 },
  ledgerRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 9, borderBottomWidth: StyleSheet.hairlineWidth },
  rowLabel: { flex: 1, fontSize: 14 },
  rowValue: { fontSize: 14, fontVariant: ['tabular-nums'] },
  chart: { flexDirection: 'row', gap: 6, marginTop: 1 },
  column: { flex: 1, alignItems: 'center', gap: 5 },
  barTrack: { height: 90, width: '100%', alignItems: 'center', justifyContent: 'flex-end', gap: 3 },
  bar: { width: '58%', borderTopLeftRadius: 2, borderTopRightRadius: 2 },
  chartText: { fontSize: 11, fontVariant: ['tabular-nums'] },
});
