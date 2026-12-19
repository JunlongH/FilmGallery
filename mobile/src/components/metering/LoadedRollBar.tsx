import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Modal, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useGalleryPalette } from '../../theme/gallery';
import { useT } from '../../i18n';
import type { FilmItem } from '../../types';
import { Icon } from '../ui';
import { useLoadedRollScope, useLoadedRolls } from './useLoadedRolls';

type BarProps = { onOpenChange?: (open: boolean) => void };

export default function LoadedRollBar({ onOpenChange }: BarProps) {
  const scope = useLoadedRollScope();
  return <RollBar key={JSON.stringify([scope.baseUrl, scope.revision])} scope={scope} onOpenChange={onOpenChange} />;
}

function RollBar({ scope, onOpenChange }: BarProps & { scope: ReturnType<typeof useLoadedRollScope> }) {
  const t = useT();
  const colors = useGalleryPalette();
  const navigation = useNavigation<any>();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const { items, selected, choose, nameOf, isoOf, refresh, loading, failed } = useLoadedRolls(scope);
  const [open, setOpen] = useState(false);
  const [choicesOpen, setChoicesOpen] = useState(false);
  const leaving = useRef(false);
  useFocusEffect(refresh);
  useEffect(() => {
    if (!open) return;
    onOpenChange?.(true);
    return () => onOpenChange?.(false);
  }, [open, onOpenChange]);

  const show = () => {
    leaving.current = false;
    setChoicesOpen(false);
    setOpen(true);
    if (!loading) refresh();
  };
  const close = () => { setOpen(false); setChoicesOpen(false); };
  const shoot = (meter: boolean) => {
    if (!selected || loading || failed || leaving.current) return;
    leaving.current = true;
    choose(selected);
    close();
    navigation.navigate('ShotLog', { itemId: selected.id, filmName: nameOf(selected), autoOpenShotMode: meter });
  };
  const cameraName = (roll: FilmItem) => roll.loaded_camera || t('shootBar.cameraUnknown');
  const subtitle = (roll: FilmItem) => {
    const iso = isoOf(roll);
    return [nameOf(roll), iso && iso > 0 ? `ISO ${iso}` : null, roll.label].filter(Boolean).join(' · ');
  };
  const title = selected ? cameraName(selected) : t('shootBar.loaded');
  const multiple = (items?.length ?? 0) > 1;
  const border = { borderColor: colors.border };
  const titleColor = { color: colors.text };
  const hintColor = { color: colors.secondary };
  const disabled = loading || failed || !selected;
  return <>
    <Pressable testID="gallery-shoot-bar" accessibilityRole="button" accessibilityState={{ expanded: open }}
      accessibilityLabel={`${t('shootBar.shoot')} · ${title}`} onPress={show}
      style={({ pressed }) => [styles.bar, border, { backgroundColor: pressed ? colors.mutedSurface : colors.surface }]}>
      <Text numberOfLines={1} style={[styles.barTitle, titleColor]}>{title}</Text>
      <Text style={[styles.barAction, titleColor]}>{t('shootBar.shoot')}</Text>
      <Icon name="chevron-up" size={17} color={colors.secondary} />
    </Pressable>
    {open && <Modal visible transparent animationType="fade" onRequestClose={close} statusBarTranslucent>
      <View style={styles.overlay}>
        <Pressable accessible={false} style={StyleSheet.absoluteFill} onPress={close} />
        <View accessibilityViewIsModal style={[styles.sheet, { maxHeight: height - insets.top - 20,
          paddingBottom: Math.max(insets.bottom, 14), backgroundColor: colors.surface }]}>
          <View style={[styles.handle, { backgroundColor: colors.border }]} />
          <View style={styles.heading}>
            <Text accessibilityRole="header" style={[styles.sheetTitle, titleColor]}>{t('shootBar.shoot')}</Text>
            <Pressable accessibilityLabel={t('common.close')} accessibilityRole="button" onPress={close} style={styles.close}>
              <Icon name="x" color={colors.secondary} size={20} />
            </Pressable>
          </View>
          {failed ? <View style={styles.status}>
            <Text accessibilityLiveRegion="polite" style={hintColor}>{t('shot.loadedRollsFailed')}</Text>
            <Pressable accessibilityRole="button" style={[styles.action, border]} onPress={refresh}>
              <Text style={[styles.actionText, titleColor]}>{t('common.retry')}</Text>
            </Pressable>
          </View> : !items || (!items.length && loading) ? <ActivityIndicator style={styles.loading} color={colors.accent} />
          : !selected ? <View style={styles.status}>
            <Text style={hintColor}>{t('shot.noLoaded')}</Text>
            <Pressable accessibilityRole="button" style={[styles.action, border]} onPress={() => {
              close(); navigation.navigate('Library', { screen: 'Inventory' });
            }}>
              <Text style={[styles.actionText, titleColor]}>{t('common.manageInventory')}</Text>
            </Pressable>
          </View> : <>
            <Pressable testID="shoot-roll-picker" disabled={!multiple}
              accessibilityRole={multiple ? 'button' : undefined}
              accessibilityState={multiple ? { expanded: choicesOpen } : undefined}
              onPress={() => setChoicesOpen(value => !value)} style={styles.current}>
              <View style={styles.flex}>
                <Text numberOfLines={2} style={[styles.camera, titleColor]}>{cameraName(selected)}</Text>
                <Text numberOfLines={2} style={[styles.subtitle, hintColor]}>{subtitle(selected)}</Text>
              </View>
              {multiple && <View style={styles.switcher}>
                <Text style={[styles.switchText, hintColor]}>{t('shootBar.change')}</Text>
                <Icon name={choicesOpen ? 'chevron-up' : 'chevron-down'} size={17} color={colors.secondary} />
              </View>}
            </Pressable>
            {choicesOpen && multiple && <ScrollView style={[styles.choices, border, { maxHeight: height * 0.34 }]}>
              {items.map(roll => {
                const checked = String(roll.id) === String(selected.id);
                return <Pressable testID={`shoot-roll-${roll.id}`} accessibilityRole="radio" accessibilityState={{ checked }}
                  style={[styles.choice, checked && { backgroundColor: colors.mutedSurface }]} key={String(roll.id)}
                  onPress={() => { choose(roll); setChoicesOpen(false); }}>
                  <View style={styles.flex}>
                    <Text style={[styles.choiceTitle, titleColor]}>{cameraName(roll)}</Text>
                    <Text style={[styles.subtitle, hintColor]}>{subtitle(roll)} · #{roll.id}</Text>
                  </View>
                  {checked && <Icon name="check" size={18} color={colors.accent} />}
                </Pressable>;
              })}
            </ScrollView>}
            <Pressable testID="shoot-meter" accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled}
              style={({ pressed }) => [styles.action, { backgroundColor: colors.accent, borderColor: colors.accent,
                opacity: disabled || pressed ? 0.68 : 1 }]} onPress={() => shoot(true)}>
              <Icon name="sun" color={colors.onAccent} size={20} />
              <Text style={[styles.actionText, { color: colors.onAccent }]}>{t('shootBar.meter')}</Text>
            </Pressable>
            <Pressable testID="shoot-log" accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled}
              style={({ pressed }) => [styles.action, border, pressed && { backgroundColor: colors.mutedSurface }]} onPress={() => shoot(false)}>
              <Icon name="notebook-pen" color={colors.text} size={20} />
              <Text style={[styles.actionText, titleColor]}>{t('shootBar.log')}</Text>
            </Pressable>
          </>}
        </View>
      </View>
    </Modal>}
  </>;
}

const styles = StyleSheet.create({
  bar: { minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 6, borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 9, marginHorizontal: 14, marginTop: 10, paddingHorizontal: 14, paddingVertical: 8 },
  barTitle: { flex: 1, fontFamily: 'serif', fontSize: 18 },
  barAction: { fontSize: 13, fontWeight: '600' },
  overlay: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.44)' },
  sheet: { borderTopLeftRadius: 21, borderTopRightRadius: 21, paddingHorizontal: 20, gap: 10 },
  handle: { alignSelf: 'center', width: 38, height: 4, borderRadius: 2, marginTop: 9 },
  heading: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  sheetTitle: { fontSize: 20, fontWeight: '600', flexShrink: 1 },
  close: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  flex: { flex: 1 },
  current: { minHeight: 56, flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 3 },
  camera: { fontFamily: 'serif', fontSize: 20 },
  subtitle: { fontSize: 13, marginTop: 3 },
  switcher: { flexDirection: 'row', gap: 3, alignItems: 'center' },
  switchText: { fontSize: 13 },
  choices: { flexShrink: 1, borderWidth: StyleSheet.hairlineWidth, borderRadius: 9 },
  choice: { padding: 12, flexDirection: 'row', alignItems: 'center', gap: 8 },
  choiceTitle: { fontSize: 15, fontWeight: '600' },
  action: { minHeight: 48, padding: 10, flexDirection: 'row', gap: 8, justifyContent: 'center',
    alignItems: 'center', borderRadius: 9, borderWidth: 1 },
  actionText: { fontSize: 15, fontWeight: '600' },
  status: { gap: 14, paddingVertical: 8 },
  loading: { padding: 24 },
});
