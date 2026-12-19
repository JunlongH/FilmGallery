import React, {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  View,
  Text,
  StyleSheet,
  FlatList,
  ActivityIndicator,
  ScrollView,
  TouchableOpacity,
  useWindowDimensions,
  type ListRenderItem,
} from 'react-native';
import { Button, Menu, SegmentedButtons } from 'react-native-paper';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useNavigation } from '@react-navigation/native';
import { ApiContext } from '../../context/ApiContext';
import { api } from '../../api/client';
import { fetchQuery, getQueryError, setQueryData } from '../../api/queryCache';
import { fetchTimelinePhotos } from '../../api/digitalTimeline';
import { useApiQuery } from '../../hooks/useApiQuery';
import { useT, getLanguage } from '../../i18n';
import { Icon } from '../../components/ui';
import GridCell from '../../components/digital/GridCell';
import { useGalleryPalette } from '../../theme/gallery';
import { usePhotoDimensions } from '../../hooks/usePhotoDimensions';
import { useGalleryBottomPadding } from '../../hooks/useGalleryBottomPadding';
import { anchorAt, anchorOffset, PHOTO_GAP, PHOTO_INSET } from '../../utils/photoRows';
import { renderPhotoRow } from '../../components/renderPhotoRow';
import { type DigitalPhoto } from '../../components/digital/DigitalPhotoGrid';
import {
  flattenPhotosToTimeline, orderTimelinePhotos,
  type GroupBy,
  type TimelineSectionItem,
} from './flattenTimeline';

interface FacetMonth {
  month: string;
  count: number;
}
interface FacetYear {
  year: string;
  count: number;
  months: FacetMonth[];
}
interface Facets {
  years: FacetYear[];
  cameras: unknown[];
  lenses: unknown[];
}

function formatMonthChipLabel(monthStr: string, locale: string): string {
  const m = Number(monthStr);
  if (!Number.isFinite(m) || m < 1 || m > 12) return monthStr;
  try {
    return new Intl.DateTimeFormat(locale, { month: 'short' }).format(
      new Date(2000, m - 1, 1),
    );
  } catch {
    return monthStr;
  }
}

export const HEADER_HEIGHT = 38;

export default function DigitalTimelineScreen() {
  const { baseUrl } = useContext(ApiContext);
  return <TimelineForServer key={baseUrl} baseUrl={baseUrl} />;
}

function TimelineForServer({ baseUrl }: { baseUrl: string }) {
  const palette = useGalleryPalette();
  const paddingBottom = useGalleryBottomPadding();
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const [width, setWidth] = useState(windowWidth);
  const [yearsOpen, setYearsOpen] = useState(false);
  const navigation = useNavigation<any>();
  const t = useT();

  const [groupBy, setGroupBy] = useState<GroupBy>('month');
  const groupingChosen = useRef(false);
  const scrollOffset = useRef(0);
  const accessibilityPrefix = React.useId();
  const listRef = useRef<FlatList<TimelineSectionItem>>(null);
  const [filterYear, setFilterYear] = useState<string | null>(null);
  const [filterMonth, setFilterMonth] = useState<string | null>(null);
  const [loadingMoreKey, setLoadingMoreKey] = useState<string | null>(null);
  const pendingMore = useRef(new Set<string>());
  const [moreErrorKey, setMoreErrorKey] = useState<string | null>(null);

  const feedKey = baseUrl ? `digitalPhotos@${baseUrl}?year=${filterYear ?? ''}&month=${filterMonth ?? ''}` : null;
  const facetsKey = baseUrl ? `digitalFacets@${baseUrl}` : null;
  const feed = useApiQuery(feedKey, () => fetchTimelinePhotos(filterYear, filterMonth), Infinity);
  const facets = useApiQuery<Facets>(facetsKey, () => api.http.get('/api/photos/facets', { mode: 'digital' }));
  const loadingMore = !!feedKey && loadingMoreKey === feedKey;
  const loadMoreFailed = !!feed.refreshError && moreErrorKey === feedKey;
  useEffect(() => {
    if (!baseUrl) return;
    let cancelled = false;
    AsyncStorage.getItem(`timeline_groupby@${baseUrl}`)
      .then((saved) => {
        if (cancelled || groupingChosen.current) return;
        if (saved === 'day' || saved === 'month') setGroupBy(saved);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [baseUrl]);

  const handleGroupByChange = useCallback(
    (next: GroupBy) => {
      groupingChosen.current = true;
      setGroupBy(next);
      if (baseUrl) {
        AsyncStorage.setItem(`timeline_groupby@${baseUrl}`, next).catch(() => {});
      }
    },
    [baseUrl],
  );

  const selectYear = (year: string | null) => {
    setFilterYear(year);
    setFilterMonth(null);
  };
  const locale = getLanguage() === 'en' ? 'en' : 'zh';
  const facetYears = facets.data?.years ?? [];
  const monthOptions = useMemo(() => {
    const year = facets.data?.years?.find(item => item.year === filterYear);
    return [...(year?.months ?? [])].sort((a, b) => a.month.localeCompare(b.month));
  }, [facets.data, filterYear]);

  const ordered = useMemo(() => orderTimelinePhotos(feed.data?.items ?? []), [feed.data]);
  const { visible, ratios, breaks, preparing, hasHidden, revealMore, reportImageSize } = usePhotoDimensions(ordered, baseUrl, false, feed.data?.hasMore);
  const sections = useMemo(() => flattenPhotosToTimeline(visible, {
    locale, unknownLabel: t('timeline.unknownMonth'), groupBy, width: width - 2 * PHOTO_INSET,
    ratios, breaks, preparing, ordered: true, maxFeaturedHeight: windowHeight * 0.75,
  }), [visible, locale, groupBy, width, windowHeight, ratios, breaks, preparing, t]);

  const onPhotoPress = (photo: DigitalPhoto) => {
    const photosKey = `digitalPhotosAggregate@${baseUrl}`;
    setQueryData(photosKey, ordered);
    navigation.navigate('PhotoView', {
      photo, photosKey, initialIndex: ordered.findIndex(item => item.id === photo.id),
      viewMode: 'positive', source_type: 'digital',
    });
  };

  const onRefresh = () => {
    if (feedKey && pendingMore.current.has(feedKey)) return;
    setMoreErrorKey(null);
    feed.refresh();
    facets.refresh();
  };

  const loadMore = (retry = false) => {
    if (!feedKey || !feed.data?.hasMore || feed.refreshing || pendingMore.current.has(feedKey)) return;
    if (!retry && getQueryError(feedKey)) return;
    const previous = feed.data;
    pendingMore.current.add(feedKey);
    setLoadingMoreKey(feedKey);
    setMoreErrorKey(null);
    fetchQuery(feedKey, () => fetchTimelinePhotos(filterYear, filterMonth, previous), 0)
      .catch(() => setMoreErrorKey(feedKey))
      .finally(() => {
        pendingMore.current.delete(feedKey);
        setLoadingMoreKey(current => current === feedKey ? null : current);
      });
  };

  const renderItem: ListRenderItem<TimelineSectionItem> = ({ item }) => {
    if (item.type === 'header') {
      return (
        <View style={[styles.headerRow, { borderColor: palette.border }]}>
          <Text style={[styles.headerText, { color: palette.text }]}>
            {item.label}
          </Text>
        </View>
      );
    }
    return renderPhotoRow(item, accessibilityPrefix, (photo, _index, width, height, nativeID) =>
      <GridCell nativeID={nativeID} reportImageSize={reportImageSize} photo={photo} baseUrl={baseUrl}
        width={width} height={height} onPress={onPhotoPress} />);
  };

  const keyExtractor = useCallback((item: TimelineSectionItem) => item.key, []);

  // Pre-compute cumulative offsets once per sections change so getItemLayout
  // is O(1) instead of O(n) per call (FlatList invokes it heavily during
  // scroll-to-index / windowing).
  const itemLayouts = useMemo(
    () => computeSectionLayouts(sections),
    [sections],
  );

  const previousLayout = useRef({ groupBy, feedKey, sections, itemLayouts });
  useLayoutEffect(() => {
    const previous = previousLayout.current;
    previousLayout.current = { groupBy, feedKey, sections, itemLayouts };
    if (previous.feedKey !== feedKey) {
      scrollOffset.current = 0;
      return;
    }
    if (scrollOffset.current <= 0 || previous.sections === sections) return;
    const y = scrollOffset.current;
    const oldRow = previous.sections.findIndex((item, index) => item.type === 'row'
      && previous.itemLayouts[index].offset + previous.itemLayouts[index].length > y);
    const anchor = previous.sections[oldRow];
    if (anchor?.type !== 'row') return;
    const { photo, distance } = anchorAt(anchor, y - previous.itemLayouts[oldRow].offset);
    const photoId = photo.id;
    const newRow = sections.findIndex(item => item.type === 'row' && item.photos.some(photo => photo.id === photoId));
    const row = sections[newRow];
    if (row?.type !== 'row') return;
    const withinRow = anchorOffset(row, row.photos.findIndex(p => p.id === photoId), distance);
    const offset = Math.max(0, itemLayouts[newRow].offset + withinRow);
    if (Math.abs(offset - y) < 0.5) return;
    scrollOffset.current = offset;
    listRef.current?.scrollToOffset({ offset, animated: false });
  }, [feedKey, groupBy, itemLayouts, sections]);

  const getItemLayout = useCallback(
    (_: any, index: number) => itemLayouts[index] ?? { length: 0, offset: 0, index },
    [itemLayouts],
  );

  const failed = !baseUrl || !!feed.error;
  const stale = !!feed.refreshError && !loadMoreFailed || !!facets.error || !!facets.refreshError;
  return (
    <View style={[styles.container, { backgroundColor: palette.background }]}>
      <View style={[styles.toolbar, { borderColor: palette.border }]}>
        <View style={styles.controls}>
          <SegmentedButtons value={groupBy} density="small" style={{ flexShrink: 1 }}
            onValueChange={v => { if (v === 'day' || v === 'month') handleGroupByChange(v); }}
            buttons={[
              { value: 'month', showSelectedCheck: true, label: t('timeline.groupByMonth'), labelStyle: styles.chipText },
              { value: 'day', showSelectedCheck: true, label: t('timeline.groupByDay'), labelStyle: styles.chipText },
            ]} />
          {facetYears.length > 0 && <Menu visible={yearsOpen} onDismiss={() => setYearsOpen(false)}
            anchor={<TouchableOpacity style={styles.filterButton} accessibilityRole="button"
              accessibilityState={{ expanded: yearsOpen }} onPress={() => setYearsOpen(true)}>
              <Icon name="calendar" size={15} color={palette.secondary} />
              <Text style={[styles.chipText, { color: palette.text }]}>{filterYear ?? t('common.all')}</Text>
              <Icon name="chevron-down" size={13} color={palette.secondary} />
            </TouchableOpacity>}>
            {[null, ...facetYears.map(year => year.year)].map(year => <Menu.Item key={year ?? ''}
              title={year ?? t('common.all')} onPress={() => { selectYear(year); setYearsOpen(false); }}
              trailingIcon={year === filterYear ? 'check' : undefined} />)}
          </Menu>}
          <TouchableOpacity style={styles.importButton} accessibilityRole="button"
            accessibilityLabel={t('digital.import.title')} onPress={() => navigation.navigate('DigitalImport')}>
            <Icon name="plus" size={21} color={palette.accent} />
          </TouchableOpacity>
        </View>
        {filterYear && monthOptions.length > 0 ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.chipsRow}
          >
            <TouchableOpacity
              onPress={() => setFilterMonth(null)}
              style={[
                styles.chip,
                {
                  backgroundColor: !filterMonth ? palette.accent : palette.surface,
                  borderColor: palette.accent,
                },
              ]}
            >
              <Text
                style={[
                  styles.chipText,
                  { color: !filterMonth ? palette.onAccent : palette.accent },
                ]}
              >
                {t('common.all')}
              </Text>
            </TouchableOpacity>
            {monthOptions.map((m) => {
              const selected = filterMonth === m.month;
              return (
                <TouchableOpacity
                  key={m.month}
                  onPress={() => setFilterMonth(m.month)}
                  style={[
                    styles.chip,
                    {
                      backgroundColor: selected ? palette.accent : palette.surface,
                      borderColor: palette.accent,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.chipText,
                      { color: selected ? palette.onAccent : palette.accent },
                    ]}
                  >
                    {formatMonthChipLabel(m.month, locale)}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </ScrollView>
        ) : null}
      </View>
      {(failed || stale) && (
        <View style={styles.notice}>
          <Text accessibilityLiveRegion="polite" style={{ color: palette.text }}>
            {t(failed ? 'home.error' : 'gallery.refreshFailed')}
          </Text>
          <View style={styles.actions}>
            <Button onPress={onRefresh}>{t('common.retry')}</Button>
            <Button onPress={() => navigation.navigate('Settings')}>{t('gallery.serverSettings')}</Button>
          </View>
        </View>
      )}
      <FlatList
        key={feedKey}
        ref={listRef}
        onLayout={event => { if (event.nativeEvent.layout.width > 0) setWidth(event.nativeEvent.layout.width); }}
        onScroll={event => { scrollOffset.current = event.nativeEvent.contentOffset.y; }}
        scrollEventThrottle={16}
        data={sections}
        keyExtractor={keyExtractor}
        renderItem={renderItem}
        getItemLayout={getItemLayout}
        onEndReached={() => {
          if (hasHidden) { if (!preparing) revealMore(); }
          else loadMore();
        }}
        onEndReachedThreshold={1.2}
        refreshing={feed.refreshing || facets.refreshing}
        onRefresh={onRefresh}
        removeClippedSubviews
        initialNumToRender={10}
        maxToRenderPerBatch={8}
        windowSize={9}
        ListEmptyComponent={
          failed ? null : feed.loading || preparing ? (
            <View style={styles.empty}><ActivityIndicator color={palette.accent} /></View>
          ) : (
            <View style={styles.empty}>
              <Icon name={filterYear ? 'filter' : 'image'} size={40} color={palette.secondary} />
              <Text style={[styles.emptyTitle, { color: palette.text }]}>
                {t(filterYear ? 'timeline.filterEmpty' : 'digital.emptyTitle')}
              </Text>
              {!filterYear && <Text style={[styles.emptyBody, { color: palette.secondary }]}>
                {t('digital.emptyBody')}
              </Text>}
            </View>
          )
        }
        ListFooterComponent={
          loadingMore || (preparing && sections.length > 0) ? (
            <View style={styles.footer}>
              <ActivityIndicator color={palette.accent} />
              <Text style={[styles.footerText, { color: palette.secondary }]}>
                {t('digital.loadingMore')}
              </Text>
            </View>
          ) : loadMoreFailed ? (
            <Button onPress={() => loadMore(true)}>{t('common.retry')}</Button>
          ) : null
        }
        contentContainerStyle={[styles.listContent, { paddingBottom }]}
        showsVerticalScrollIndicator={false}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  toolbar: {
    paddingTop: 2,
    paddingHorizontal: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,

  },
  chipsRow: {
    alignItems: 'center',
    flexDirection: 'row',
    paddingVertical: 4,
  },
  chip: {
    minHeight: 36,
    paddingHorizontal: 14,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    marginRight: 8,
    justifyContent: 'center',
    alignItems: 'center',
  },
  chipText: {
    fontSize: 12,
    fontWeight: '600' as const,
    includeFontPadding: false,
    textAlignVertical: 'center',
  },
  notice: { padding: 12, alignItems: 'center' },
  actions: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center' },
  listContent: {
    paddingHorizontal: PHOTO_INSET,
  },
  headerRow: {
    paddingHorizontal: 12,
    height: HEADER_HEIGHT,
    justifyContent: 'flex-end',
    paddingBottom: 6,
    paddingTop: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerText: {
    fontSize: 14,
    fontFamily: 'serif',
    fontWeight: '500' as const,
  },
  controls: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  filterButton: { flexDirection: 'row', alignItems: 'center', minHeight: 44, gap: 3 },
  importButton: { minWidth: 44, minHeight: 44, marginLeft: 'auto', justifyContent: 'center', alignItems: 'center' },
  empty: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 60,
    paddingHorizontal: 24,
  },
  emptyTitle: {
    fontSize: 16,
    fontWeight: '600' as const,
    marginTop: 12,
  },
  emptyBody: {
    fontSize: 13,
    marginTop: 6,
    textAlign: 'center',
  },
  footer: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 16,
    gap: 8,
  },
  footerText: {
    fontSize: 12,
  },
});

export interface SectionLayout {
  length: number;
  offset: number;
  index: number;
}

/**
 * Cumulative layout table for a flattened timeline. Each entry i gives the
 * { length, offset } FlatList expects for getItemLayout(_, i). Headers contribute
 * their measured height; photo rows include their gutter. Pre-computed once so lookups are O(1).
 */
export function computeSectionLayouts(sections: TimelineSectionItem[]): SectionLayout[] {
  const out: SectionLayout[] = new Array(sections.length);
  let acc = 0;
  for (let i = 0; i < sections.length; i++) {
    const item = sections[i];
    const length = item.type === 'header' ? HEADER_HEIGHT : item.height + PHOTO_GAP;
    out[i] = { length, offset: acc, index: i };
    acc += length;
  }
  return out;
}
