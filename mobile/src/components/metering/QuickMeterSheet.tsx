import React, { useEffect, useCallback, useRef, useMemo } from 'react';
import { 
  View, 
  Text, 
  StyleSheet, 
  Modal,
  TouchableOpacity,
  TouchableWithoutFeedback,
  FlatList,
  ActivityIndicator,
  Animated,
  useWindowDimensions,
} from 'react-native';
import { useLoadedRollScope, useLoadedRolls } from './useLoadedRolls';
import type { FilmItem } from '../../types';
import { Button, useTheme } from 'react-native-paper';
import { useNavigation } from '@react-navigation/native';
import { Icon } from '../ui';
import { useT } from '../../i18n';

export interface QuickMeterSheetProps {
  visible: boolean;
  onClose: () => void;
  /**
   * Optional override for what happens when a loaded film is picked. When
   * omitted, the sheet navigates to ShotLog with autoOpenShotMode=true (the
   * original FAB-style "quick meter" flow). When provided, the caller takes
   * over — e.g. LibraryScreen navigates to ShotLog WITHOUT auto-opening the
   * metering modal.
   */
  onSelectItem?: (item: FilmItem, filmName: string) => void;
}

export default function QuickMeterSheet({ visible, ...props }: QuickMeterSheetProps) {
  return visible ? <ScopedPicker {...props} /> : null;
}

function ScopedPicker(props: Omit<QuickMeterSheetProps, 'visible'>) {
  const scope = useLoadedRollScope();
  return <LoadedRollPicker key={JSON.stringify([scope.baseUrl, scope.revision])} scope={scope} {...props} />;
}

function LoadedRollPicker({ scope, onClose, onSelectItem }: Omit<QuickMeterSheetProps, 'visible'> & { scope: ReturnType<typeof useLoadedRollScope> }) {
  const theme = useTheme();
  const t = useT();
  const navigation = useNavigation<any>();
  const { height } = useWindowDimensions();
  const { items, failed, refresh, lastId, choose, nameOf, isoOf } = useLoadedRolls(scope);
  const choiceMade = useRef(false);
  useEffect(refresh, [refresh]);
  const slideAnim = useRef(new Animated.Value(height)).current;
  const backdropAnim = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    const animation = Animated.parallel([
      Animated.timing(backdropAnim, { toValue: 1, duration: 200, useNativeDriver: true }),
      Animated.spring(slideAnim, { toValue: 0, useNativeDriver: true, friction: 8 }),
    ]);
    animation.start();
    return () => animation.stop();
  }, [backdropAnim, slideAnim]);

  const select = useCallback((item: FilmItem) => {
    if (choiceMade.current) return;
    choiceMade.current = true;
    const name = nameOf(item);
    choose(item);
    onClose();
    if (onSelectItem) onSelectItem(item, name);
    else navigation.navigate('ShotLog', { itemId: item.id, filmName: name, autoOpenShotMode: true });
  }, [nameOf, choose, navigation, onClose, onSelectItem]);

  useEffect(() => {
    if (items?.length === 1) select(items[0]);
  }, [items, select]);

  const ordered = useMemo(() => {
    if (!items || !lastId) return items ?? [];
    const last = items.find(item => String(item.id) === lastId);
    return last ? [last, ...items.filter(item => item !== last)] : items;
  }, [items, lastId]);

  const close = () => {
    choiceMade.current = true;
    onClose();
  };
  const styles = useMemo(() => createStyles(theme), [theme]);

  return (
    <Modal
      visible
      transparent
      animationType="none"
      onRequestClose={close}
    >
      <View style={styles.container}>
        <TouchableWithoutFeedback onPress={close}>
          <Animated.View 
            style={[styles.backdrop, { opacity: backdropAnim }]} 
          />
        </TouchableWithoutFeedback>
        
        <Animated.View 
          style={[styles.sheet, { maxHeight: height * 0.85, transform: [{ translateY: slideAnim }] }]}
        >
          <View style={styles.handle} />
          
          <View style={styles.header}>
            <View style={styles.headerIcon}>
              <Icon name="gauge" size={22} color={theme.colors.primary} />
            </View>
            <Text style={styles.headerTitle}>{t(onSelectItem ? 'shot.pickLoadedRoll' : 'shot.quickMeter')}</Text>
            <TouchableOpacity onPress={close} accessibilityRole="button" accessibilityLabel={t('common.close')} hitSlop={10}>
              <Icon name="x" size={24} color={theme.colors.onSurfaceVariant} />
            </TouchableOpacity>
          </View>

          <View style={styles.content}>
            {failed ? (
              <View style={styles.errorContainer}>
                <Text accessibilityLiveRegion="polite" style={styles.errorText}>{t('shot.loadedRollsFailed')}</Text>
                <Button onPress={refresh}>{t('common.retry')}</Button>
              </View>
            ) : !items || items.length === 1 ? (
              <View style={styles.loadingContainer}>
                <ActivityIndicator size="large" color={theme.colors.primary} />
                <Text style={styles.loadingText}>{t('shot.loading')}</Text>
              </View>
            ) : items.length === 0 ? (
              <View style={styles.emptyContainer}>
                <Icon name="film" size={48} color={theme.colors.onSurfaceVariant} />
                <Text style={styles.emptyText}>
                  {t('shot.noLoaded')}
                </Text>
              </View>
            ) : (
              <FlatList
                data={ordered}
                keyExtractor={(item) => String(item.id)}
                renderItem={({ item }) => {
                  const iso = isoOf(item);
                  const meta = [
                    String(item.id) === lastId ? t('shot.lastUsed') : null,
                    item.label,
                    nameOf(item),
                  ].filter(Boolean).join(' · ');
                  
                  return (
                    <TouchableOpacity
                      style={styles.filmItem}
                      accessibilityRole="button"
                      onPress={() => select(item)}
                      activeOpacity={0.7}
                    >
                      <View style={styles.filmIcon}>
                        <Icon name="film" size={22} color={theme.colors.primary} />
                      </View>
                      <View style={styles.filmInfo}>
                        <Text style={styles.filmName}>{item.loaded_camera || t('shootBar.cameraUnknown')}</Text>
                        {meta ? <Text style={styles.filmMeta}>{meta}</Text> : null}
                      </View>
                      {Number(iso) > 0 && (
                        <View style={styles.isoBadge}><Text style={styles.isoText}>ISO {iso}</Text></View>
                      )}
                    </TouchableOpacity>
                  );
                }}
              />
            )}
          </View>

          <View style={styles.footer}>
            <TouchableOpacity
              style={styles.footerButton}
              onPress={() => {
                close();
                navigation.navigate('Library', { screen: 'Inventory' });
              }}
            >
              <Icon name="package" size={18} color={theme.colors.onSurfaceVariant} />
              <Text style={styles.footerButtonText}>{t('common.manageInventory')}</Text>
            </TouchableOpacity>
          </View>
        </Animated.View>
      </View>
    </Modal>
  );
}

const createStyles = (theme: any) =>
  StyleSheet.create({
    backdrop: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      backgroundColor: 'rgba(0,0,0,0.5)',
    },
    container: {
      flex: 1,
      justifyContent: 'flex-end',
    },
    sheet: {
      backgroundColor: theme.colors.surface,
      borderTopLeftRadius: 24,
      borderTopRightRadius: 24,
      shadowColor: '#000',
      shadowOffset: { width: 0, height: -4 },
      shadowOpacity: 0.25,
      shadowRadius: 12,
      elevation: 12,
    },
    handle: {
      width: 40,
      height: 4,
      backgroundColor: theme.colors.outline,
      borderRadius: 2,
      alignSelf: 'center',
      marginTop: 12,
      marginBottom: 8,
    },
    header: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'center',
      paddingHorizontal: 20,
      paddingBottom: 16,
      borderBottomWidth: 1,
      borderBottomColor: theme.colors.outlineVariant,
    },
    headerTitle: {
      flexShrink: 1,
      fontSize: 17,
      fontWeight: '700' as const,
      color: theme.colors.onSurface,
    },
    headerIcon: {
      width: 44,
      height: 44,
      borderRadius: 22,
      backgroundColor: theme.colors.primaryContainer,
      justifyContent: 'center',
      alignItems: 'center',
    },
    content: {
      flexShrink: 1,
    },
    loadingContainer: {
      justifyContent: 'center',
      alignItems: 'center',
      padding: 40,
    },
    loadingText: {
      marginTop: 12,
      color: theme.colors.onSurfaceVariant,
      fontSize: 14,
    },
    errorContainer: {
      justifyContent: 'center',
      alignItems: 'center',
      padding: 40,
    },
    errorText: {
      color: theme.colors.error,
      fontSize: 14,
      textAlign: 'center',
      marginTop: 12,
    },
    emptyContainer: {
      justifyContent: 'center',
      alignItems: 'center',
      padding: 40,
    },
    emptyText: {
      color: theme.colors.onSurfaceVariant,
      fontSize: 14,
      textAlign: 'center',
      marginTop: 12,
    },
    filmItem: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingVertical: 12,
      paddingHorizontal: 16,
      borderBottomWidth: 1,
      borderBottomColor: theme.colors.outlineVariant,
    },
    filmIcon: {
      width: 40,
      height: 40,
      borderRadius: 10,
      backgroundColor: theme.colors.primaryContainer,
      justifyContent: 'center',
      alignItems: 'center',
      marginRight: 14,
    },
    filmInfo: {
      flex: 1,
    },
    filmName: {
      fontSize: 16,
      fontWeight: '600' as const,
      color: theme.colors.onSurface,
    },
    filmMeta: {
      fontSize: 13,
      color: theme.colors.onSurfaceVariant,
      marginTop: 2,
    },
    isoBadge: {
      backgroundColor: theme.colors.secondaryContainer,
      paddingHorizontal: 10,
      paddingVertical: 4,
      borderRadius: 12,
    },
    isoText: {
      fontSize: 12,
      fontWeight: '600' as const,
      color: theme.colors.secondary,
    },
    footer: {
      flexShrink: 0,
      padding: 16,
      paddingBottom: 32,
      borderTopWidth: 1,
      borderTopColor: theme.colors.outlineVariant,
    },
    footerButton: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      padding: 14,
      borderRadius: 12,
      backgroundColor: theme.colors.surfaceVariant,
      gap: 8,
    },
    footerButtonText: {
      fontSize: 14,
      fontWeight: '500' as const,
      color: theme.colors.onSurfaceVariant,
    },
  });
