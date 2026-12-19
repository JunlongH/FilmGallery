import React from 'react';
import { Text, TouchableOpacity, View, StyleSheet, type StyleProp, type ViewStyle } from 'react-native';
import CachedImage from './CachedImage';
import { Icon } from './ui';
import { useGalleryPalette } from '../theme/gallery';

interface TagCardProps {
  coverUri: string | null;
  title: string;
  subtitle: string;
  style?: StyleProp<ViewStyle>;
  onPress: () => void;
}

export default function TagCard({ coverUri, title, subtitle, style, onPress }: TagCardProps) {
  const palette = useGalleryPalette();
  return (
    <TouchableOpacity accessibilityRole="button" style={style} onPress={onPress} activeOpacity={0.85}>
      <View style={[styles.cover, { backgroundColor: palette.mutedSurface }]}>
        {coverUri ? <CachedImage uri={coverUri} contentFit="cover" style={StyleSheet.absoluteFill} />
          : <Icon name="image" size={26} color={palette.secondary} />}
      </View>
      <Text numberOfLines={2} style={[styles.title, { color: palette.text }]}>{title}</Text>
      <Text style={[styles.count, { color: palette.secondary }]}>{subtitle}</Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  cover: { width: '100%', aspectRatio: 1, borderRadius: 5, overflow: 'hidden', alignItems: 'center', justifyContent: 'center' },
  title: { fontSize: 15, lineHeight: 20, fontWeight: '600', marginTop: 7 },
  count: { fontSize: 12, lineHeight: 17, marginTop: 1 },
});
