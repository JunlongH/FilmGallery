import React, { useCallback, useContext, useLayoutEffect, useMemo, useState } from 'react';
import { Platform, StyleSheet, Text, TouchableOpacity, useWindowDimensions, View } from 'react-native';
import { Switch } from 'react-native-paper';
import { api } from '../../api/client';
import PhotoRowList from '../../components/PhotoRowList';
import GridCell from '../../components/digital/GridCell';
import SkeletonBox from '../../components/SkeletonBox';
import { Icon } from '../../components/ui';
import { ApiContext } from '../../context/ApiContext';
import { useApiQuery } from '../../hooks/useApiQuery';
import { useT } from '../../i18n';
import { useGalleryPalette } from '../../theme/gallery';
import { parseLocalDate, toISODateString } from '../../utils/date';
import { type PhotoPathSource } from '../../utils/urls';
import { isFavoritePhoto } from '../../utils/photoFavorite';

interface RollPhoto extends PhotoPathSource {
  id: string | number;
  frame_number?: string | number | null;
  rating?: number;
}

const columns = 3;
const gutter = 2;
const inset = 8;
const serif = Platform.select({ ios: 'Georgia', default: 'serif' });

export default function RollDetailScreen({ route, navigation }: any) {
  const palette = useGalleryPalette();
  const t = useT();
  const { rollId, rollName } = route.params;
  const { baseUrl } = useContext(ApiContext);
  const [expanded, setExpanded] = useState(false);
  const [showNegatives, setShowNegatives] = useState(false);
  const { width } = useWindowDimensions();
  const tileSize = Math.floor((width - 2 * inset - (columns - 1) * gutter) / columns);

  const rollKey = baseUrl ? `roll:${rollId}@${baseUrl}` : null;
  const photosKey = baseUrl ? `rollPhotos:${rollId}@${baseUrl}` : null;
  const rollQuery = useApiQuery<any>(rollKey, () => api.http.get(`/api/rolls/${rollId}`));
  const photosQuery = useApiQuery<RollPhoto[]>(photosKey, () => api.http.get(`/api/rolls/${rollId}/photos`));
  const roll = rollQuery.data;
  const frames = useMemo(() => (photosQuery.data ?? []).map((photo, index) => {
    const frame = String(photo.frame_number ?? '').trim() || String(index + 1);
    return { photo, frame: /^\d$/.test(frame) ? frame.padStart(2, '0') : frame };
  }), [photosQuery.data]);
  const negatives = useMemo(() => frames.filter(({ photo }) => photo.negative_rel_path), [frames]);
  const negativeOnly = showNegatives && negatives.length > 0;
  const visibleFrames = negativeOnly ? negatives : frames;

  const visiblePhotos = useMemo(() => visibleFrames.map(item => item.photo), [visibleFrames]);

  const refresh = useCallback(() => {
    rollQuery.refresh();
    photosQuery.refresh();
  }, [rollQuery.refresh, photosQuery.refresh]);
  const refreshLabel = t('common.refresh');
  useLayoutEffect(() => {
    navigation.setOptions({
      headerStyle: { backgroundColor: palette.background },
      headerTintColor: palette.text,
      headerTitleStyle: { fontSize: 16, fontWeight: '500' },
      headerShadowVisible: false,
      headerRight: () => (
        <TouchableOpacity style={styles.headerButton} onPress={refresh}
          accessibilityRole="button" accessibilityLabel={refreshLabel}>
          <Icon name="refresh-cw" size={19} color={palette.secondary} />
        </TouchableOpacity>
      ),
    });
  }, [navigation, palette, refresh, refreshLabel]);

  const camera = roll?.display_camera || roll?.camera_equip_name || roll?.camera;
  const film = roll?.film_name_joined || roll?.film_type;
  const dateRange = [roll?.start_date, roll?.end_date]
    .map(parseLocalDate).filter((date): date is Date => date !== null).map(toISODateString);
  const metadata = [
    [t('roll.camera'), camera],
    [t('roll.filmStock'), film],
    [t('roll.lens'), roll?.display_lens || roll?.lens_equip_name || roll?.lens],
    ['ISO', roll?.film_iso_joined || roll?.iso],
    [t('shot.date'), [...new Set(dateRange)].join(' – ')],
    [t('roll.notes'), roll?.notes],
  ].filter(([, value]) => value != null && value !== '');
  const hasError = Boolean(!baseUrl || rollQuery.error || photosQuery.error);
  const refreshFailed = Boolean(rollQuery.refreshError || photosQuery.refreshError);
  const header = (
    <View style={styles.header}>
      <Text accessibilityRole="header" style={[styles.title, { color: palette.text }]}>
        {roll?.title || rollName || t('home.rollFallback', { id: rollId })}
      </Text>
      {metadata.length > 0 && (
        <View style={styles.summaryRow}>
          <Text style={[styles.subtitle, { color: palette.secondary }]}>{[camera, film].filter(Boolean).join(' · ')}</Text>
          <TouchableOpacity onPress={() => setExpanded(value => !value)} style={styles.detailsButton}
            accessibilityRole="button" accessibilityState={{ expanded }}
            accessibilityLabel={expanded ? t('roll.collapse') : t('roll.expand')}>
            <Text style={[styles.controlText, { color: palette.accent }]}>{t('roll.details')}</Text>
            <Icon name={expanded ? 'chevron-up' : 'chevron-down'} size={16} color={palette.accent} />
          </TouchableOpacity>
        </View>
      )}
      {expanded && metadata.length > 0 && (
        <View style={[styles.details, { backgroundColor: palette.mutedSurface }]}>
          {metadata.map(([label, value]) => (
            <View key={label} style={styles.detailRow}>
              <Text style={[styles.detailLabel, { color: palette.secondary }]}>{label}</Text>
              <Text selectable style={[styles.detailValue, { color: palette.text }]}>{value}</Text>
            </View>
          ))}
        </View>
      )}
      {(hasError || refreshFailed) && (
        <TouchableOpacity onPress={refresh} accessibilityRole="button" style={styles.notice}>
          <Text style={{ color: palette.secondary }}>{t(hasError ? 'home.error' : 'gallery.refreshFailed')}</Text>
          <Text style={[styles.controlText, { color: palette.accent }]}>{t('common.retry')}</Text>
        </TouchableOpacity>
      )}
      <View style={[styles.toolbar, { borderColor: palette.border }]}>
        {photosQuery.data !== undefined && (
          <Text style={[styles.count, { color: palette.text }]}>{t('common.photosCount', { count: visibleFrames.length })}</Text>
        )}
        {negatives.length > 0 && (
          <View style={styles.toggleRow}>
            <Text style={{ color: palette.secondary }}>{t('roll.negatives')}</Text>
            <Switch value={negativeOnly} onValueChange={setShowNegatives} color={palette.accent}
              accessibilityLabel={t('roll.negatives')} />
          </View>
        )}
      </View>
    </View>
  );

  return (
    <PhotoRowList
      key={JSON.stringify([rollId, baseUrl, negativeOnly])}
      photos={visiblePhotos}
      baseUrl={baseUrl}
      negative={negativeOnly}
      ListHeaderComponent={header}
      ListEmptyComponent={baseUrl && photosQuery.loading ? (
        <View style={styles.skeletonGrid}>
          {Array.from({ length: 9 }, (_, index) => (
            <SkeletonBox key={index} width={tileSize} height={tileSize} style={styles.skeleton} />
          ))}
        </View>
      ) : !hasError ? <Text style={[styles.empty, { color: palette.secondary }]}>{t('overview.emptyTitle')}</Text> : null}
      renderPhoto={(photo, index, width, height, reportImageSize, nativeID) => {
        const frame = visibleFrames[index].frame;
        return <GridCell nativeID={nativeID} reportImageSize={reportImageSize} photo={photo} baseUrl={baseUrl} width={width} height={height}
          negative={negativeOnly} label={t('roll.frame', { frame })}
          onPress={() => navigation.navigate('PhotoView', {
            photo, rollId, photosKey, initialIndex: index, negativeOnly,
            viewMode: negativeOnly ? 'negative' : 'positive',
          })}>
          <View style={styles.frameBadge}><Text style={styles.frameNumber}>{frame}</Text></View>
          {isFavoritePhoto(photo) && (
            <View style={styles.favoriteBadge}><Icon name="heart" size={12} color="#fff" fill="#fff" /></View>
          )}
        </GridCell>;
      }}
    />
  );
}

const styles = StyleSheet.create({
  headerButton: { minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  header: { paddingHorizontal: 14, paddingTop: 4 },
  title: { fontFamily: serif, fontWeight: '500', fontSize: 26, marginBottom: 4 },
  summaryRow: { flexDirection: 'row', gap: 8, alignItems: 'center', paddingBottom: 4 },
  subtitle: { flex: 1, fontFamily: serif, fontSize: 15 },
  detailsButton: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 4 },
  controlText: { fontSize: 14, fontWeight: '500' },
  details: { borderRadius: 6, padding: 12, gap: 8, marginBottom: 10 },
  detailRow: { flexDirection: 'row', alignItems: 'baseline', gap: 12 },
  detailLabel: { minWidth: 52, maxWidth: '40%', fontSize: 13 },
  detailValue: { flex: 1, fontSize: 14 },
  notice: { minHeight: 44, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  toolbar: { minHeight: 46, borderTopWidth: StyleSheet.hairlineWidth, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  count: { fontSize: 14, fontVariant: ['tabular-nums'] },
  toggleRow: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  frameBadge: { position: 'absolute', top: 4, left: 4, backgroundColor: 'rgba(0,0,0,0.55)', paddingHorizontal: 4, paddingVertical: 1, borderRadius: 2 },
  frameNumber: { fontSize: 12, color: '#fff', fontVariant: ['tabular-nums'] },
  favoriteBadge: { position: 'absolute', bottom: 4, right: 4, backgroundColor: 'rgba(0,0,0,0.55)', borderRadius: 10, padding: 3 },
  skeletonGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: gutter },
  skeleton: { borderRadius: 0 },
  empty: { textAlign: 'center', padding: 24 },
});
