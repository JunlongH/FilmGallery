import React, { useContext, useMemo } from 'react';
import { View, FlatList, StyleSheet, useWindowDimensions, TouchableOpacity } from 'react-native';
import { Text, useTheme } from 'react-native-paper';
import { Icon } from '../../components/ui';
import { ApiContext } from '../../context/ApiContext';
import { api } from '../../api/client';
import { useT } from '../../i18n';
import { buildUploadUrl } from '../../utils/urlHelper';
import FilmCard from '../../components/FilmCard';
import SkeletonBox from '../../components/SkeletonBox';
import { useApiQuery } from '../../hooks/useApiQuery';

const numColumns = 2;

export default function FilmsScreen({ navigation }: any) {
  const theme = useTheme();
  const t = useT();
  const { width } = useWindowDimensions();
  const itemSize = Math.floor((width - 40) / numColumns);
  const { baseUrl } = useContext(ApiContext);

  const { data, loading, refresh } = useApiQuery<any[]>(
    baseUrl ? `films@${baseUrl}` : null,
    () => api.http.get('/api/films'),
  );
  const films = useMemo(() => data ?? [], [data]);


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
    const coverUri = buildUploadUrl(item.thumbPath, baseUrl);
    // Film name already contains full information (brand + model)
    const displayTitle = item.name || '';
    // Build right text with format and category
    const rightText = item.format && item.format !== '135'
      ? `${item.format} • ${item.category}`
      : item.category;
    return (
      <FilmCard
        coverUri={coverUri}
        title={displayTitle}
        leftText={item.iso ? `ISO ${item.iso}` : undefined}
        rightText={rightText}
        style={[styles.gridItem, { width: itemSize }]}
        onPress={() => navigation.navigate('FilmRolls', { filmId: item.id, filmName: displayTitle })}
      />
    );
  };

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      {loading ? (
        <View style={styles.skeletonGrid}>
          {Array.from({ length: 6 }).map((_, i) => (
            <SkeletonBox key={i} width={itemSize} height={itemSize} style={styles.skeletonItem} />
          ))}
        </View>
      ) : (
        <FlatList
          data={films}
          renderItem={renderItem}
          keyExtractor={item => item.id.toString()}
          contentContainerStyle={styles.list}
          ListEmptyComponent={<Text style={{ textAlign: 'center', color: theme.colors.onSurfaceVariant }}>{t('films.empty')}</Text>}
          numColumns={numColumns}
          columnWrapperStyle={styles.columnWrapper}
          initialNumToRender={8}
          windowSize={7}
          maxToRenderPerBatch={8}
          removeClippedSubviews={true}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  list: { padding: 16 },
  columnWrapper: { justifyContent: 'space-between' },
  gridItem: { marginBottom: 12 },
  skeletonGrid: { flexDirection: 'row', flexWrap: 'wrap', padding: 16, justifyContent: 'space-between' },
  skeletonItem: { marginBottom: 12, borderRadius: 12 },
});
