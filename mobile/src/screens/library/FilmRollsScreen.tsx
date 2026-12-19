import React, { useContext, useMemo } from 'react';
import { View, FlatList, StyleSheet, RefreshControl, TouchableOpacity } from 'react-native';
import { Text, useTheme } from 'react-native-paper';
import FilmCard from '../../components/FilmCard';
import { buildUploadUrl } from '../../utils/urlHelper';
import SkeletonBox from '../../components/SkeletonBox';
import { spacing, radius } from '../../theme';
import { ApiContext } from '../../context/ApiContext';
import { Icon } from '../../components/ui';
import { api } from '../../api/client';
import { format } from 'date-fns';
import { parseLocalDate } from '../../utils/date';
import { useApiQuery } from '../../hooks/useApiQuery';
import { useT } from '../../i18n';

export default function FilmRollsScreen({ route, navigation }: any) {
  const theme = useTheme();
  const t = useT();
  const { filmId, filmName } = route.params;
  const { baseUrl } = useContext(ApiContext);

  // Shares the cached rolls list with the Timeline — no extra request when warm
  const { data, error: queryError, loading, refreshing, refresh } = useApiQuery<any[]>(
    baseUrl ? `rolls@${baseUrl}` : null,
    () => api.http.get('/api/rolls'),
  );
  const rolls = useMemo(
    () => (data ?? []).filter((r: any) => String(r.filmId ?? r.film_id) === String(filmId)),
    [data, filmId],
  );
  const error = rolls.length === 0 && queryError ? t('home.error') : null;

  React.useEffect(() => {
    navigation.setOptions({ title: filmName || t('title.filmRolls') });
  }, [navigation, filmName]);

  // Header refresh button
  React.useLayoutEffect(() => {
    navigation.setOptions({
      headerRight: () => (
        <TouchableOpacity
          style={{ marginRight: 16, padding: 4 }}
          accessibilityRole="button" accessibilityLabel={t('common.refresh')}
          onPress={refresh}
        >
          <Icon name="refresh-cw" size={20} color={theme.colors.primary} />
        </TouchableOpacity>
      )
    });
  }, [navigation, theme, refresh, t]);

  const renderItem = ({ item }: any) => {
    const title = item.title || t('home.rollFallback', { id: item.id });
    const dates = [item.start_date, item.end_date].map(value => parseLocalDate(value))
      .filter((date): date is Date => !!date && Number.isFinite(date.getTime()))
      .map(date => format(date, 'yyyy-MM-dd'));
    return (
      <FilmCard
        title={title}
        coverUri={buildUploadUrl(item.coverPath || item.cover_photo, baseUrl)}
        leftText={item.film_name_joined || item.film_type || t('home.unknownFilm')}
        rightText={dates.join(' – ')}
        aspectRatio={2.25}
        style={styles.card}
        onPress={() => navigation.navigate('RollDetail', { rollId: item.id, rollName: title })}
      />
    );
  };

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      {error && (
        <View style={[styles.errorContainer, { backgroundColor: theme.colors.surfaceVariant }]}>
          <Text style={[styles.errorText, { color: theme.colors.error }]}>{error}</Text>
        </View>
      )}
      
      {loading && rolls.length === 0 ? (
        <View style={styles.list}>
          {[0, 1].map((i) => (
            <SkeletonBox key={i} height={160} style={styles.skeletonCard} />
          ))}
        </View>
      ) : (
        <FlatList
          data={rolls}
          renderItem={renderItem}
          keyExtractor={item => item.id.toString()}
          contentContainerStyle={styles.list}
          refreshControl={
            <RefreshControl refreshing={refreshing} onRefresh={refresh} colors={[theme.colors.primary]} />
          }
          ListEmptyComponent={!loading ? <Text style={[styles.empty, { color: theme.colors.onSurfaceVariant }]}>{t('films.noRolls')}</Text> : null}
          initialNumToRender={6}
          windowSize={7}
          maxToRenderPerBatch={6}
          removeClippedSubviews={true}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  list: {
    padding: spacing.lg,
  },
  card: {
    marginBottom: spacing.lg,
    borderRadius: radius.md,
    overflow: 'hidden',
  },
  errorContainer: {
    padding: spacing.md,
  },
  errorText: {
    textAlign: 'center',
  },
  empty: {
    textAlign: 'center',
    marginTop: spacing.lg,
  },
  skeletonCard: {
    borderRadius: radius.md,
    marginBottom: spacing.lg,
  },
});
