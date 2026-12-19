import React from 'react';
import { View, StyleSheet, TouchableOpacity, type StyleProp, type ViewStyle } from 'react-native';
import { Card, Text, useTheme } from 'react-native-paper';
import CachedImage from './CachedImage';

export interface FilmCardProps {
  coverUri?: string | null;
  title?: string;
  leftText?: string;
  rightText?: string;
  style?: StyleProp<ViewStyle>;
  onPress?: () => void;
  aspectRatio?: number;
}

export default function FilmCard({ coverUri, title, leftText, rightText, style, onPress, aspectRatio = 1.5 }: FilmCardProps) {
  const theme = useTheme();
  return (
    <TouchableOpacity onPress={onPress} style={style} activeOpacity={0.85}>
      <Card style={[styles.card, { backgroundColor: theme.colors.surface, borderColor: theme.colors.outlineVariant }]} mode="outlined">
        {coverUri ? <CachedImage uri={coverUri} contentFit="cover" style={{ width: '100%', aspectRatio }} /> : null}
        <View style={styles.caption}>
          <Text variant="titleMedium" numberOfLines={2}>{title}</Text>
          {(leftText || rightText) ? <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }} numberOfLines={2}>
            {[leftText, rightText].filter(Boolean).join(' · ')}
          </Text> : null}
        </View>
      </Card>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  card: { borderRadius: 8, overflow: 'hidden' },
  caption: { paddingHorizontal: 12, paddingVertical: 10, gap: 3 },
});
