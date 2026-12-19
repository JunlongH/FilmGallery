import React, { createContext, memo, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, PixelRatio, Pressable, StyleSheet, Text, View } from 'react-native';
import { Image, type ImageLoadEventData } from 'expo-image';
import { Gesture, GestureDetector, type TouchData } from 'react-native-gesture-handler';
import Animated, { cancelAnimation, useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { runOnJS } from 'react-native-worklets';
import { useT } from '../../i18n';

export const PagerGestureContext = createContext<ReturnType<typeof Gesture.Native> | null>(null);

type Size = { width: number; height: number };
type Pose = { scale: number; x: number; y: number };
export type ViewerSource = { id: number | string; uri: string; thumbUri?: string; headers?: Record<string, string> };
type Props = {
  active: boolean;
  imageSrc: ViewerSource;
  viewport: Size;
  onSingleTap: () => void;
  onRequestClose: () => void;
};

const fit: Pose = { scale: 1, x: 0, y: 0 };
const fitTolerance = 1.04;
const settle = { duration: 160 };

export function movePhoto(pose: Pose, scale: number, fromX: number, fromY: number, toX: number, toY: number, viewport: Size, aspect: number): Pose {
  'worklet';
  const nextScale = Math.min(6, Math.max(1, scale));
  const ratio = nextScale / pose.scale;
  const cx = viewport.width / 2;
  const cy = viewport.height / 2;
  const width = Math.min(viewport.width, viewport.height * aspect);
  const height = width / aspect;
  const limitX = Math.max(0, (width * nextScale - viewport.width) / 2);
  const limitY = Math.max(0, (height * nextScale - viewport.height) / 2);
  const x = toX - cx - (fromX - cx - pose.x) * ratio;
  const y = toY - cy - (fromY - cy - pose.y) * ratio;
  return { scale: nextScale, x: Math.max(-limitX, Math.min(limitX, x)), y: Math.max(-limitY, Math.min(limitY, y)) };
}

function contact(touches: TouchData[]) {
  'worklet';
  const a = touches[0];
  const b = touches[1] ?? a;
  return { count: touches.length, x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, span: Math.hypot(a.x - b.x, a.y - b.y) };
}

function PhotoGesturePage({ active, imageSrc, viewport, onSingleTap, onRequestClose }: Props) {
  const pager = useContext(PagerGestureContext)!;
  const t = useT();
  const [showFull, setShowFull] = useState(false);
  const [visible, setVisible] = useState(false);
  const [thumbFailed, setThumbFailed] = useState(false);
  const [fullFailed, setFullFailed] = useState(false);
  const fullLoaded = useRef<string | null>(null);
  const hasFull = !!imageSrc.uri && imageSrc.uri !== imageSrc.thumbUri;
  const detailScale = Math.max(1, Math.min(2, 4096 / (Math.max(viewport.width, viewport.height) * PixelRatio.get())));
  const fullStyle = {
    position: 'absolute' as const,
    width: viewport.width * detailScale,
    height: viewport.height * detailScale,
    left: viewport.width * (1 - detailScale) / 2,
    top: viewport.height * (1 - detailScale) / 2,
    transform: [{ scale: 1 / detailScale }],
  };
  const pose = useSharedValue(fit);
  const aspect = useSharedValue(viewport.width / viewport.height);
  const last = useSharedValue({ count: 0, x: 0, y: 0, span: 0 });
  const pinch = useSharedValue({ pose: fit, x: 0, y: 0, span: 0 });
  const owned = useSharedValue(false);
  const dismiss = useSharedValue(false);
  const down = useSharedValue({ x: 0, y: 0 });
  const pulled = useSharedValue(0);

  useEffect(() => {
    if (!active) {
      pose.value = fit;
      return;
    }
    if (!imageSrc.thumbUri) {
      setShowFull(true);
      return;
    }
    const timer = setTimeout(() => setShowFull(true), 110);
    return () => clearTimeout(timer);
  }, [active, imageSrc.thumbUri, pose]);

  const gesture = useMemo(() => {
    const pan = Gesture.Manual().blocksExternalGesture(pager)
      .onTouchesDown((e, manager) => {
        const p = contact(e.allTouches);
        last.value = p;
        if (p.count === 1) {
          cancelAnimation(pose);
          if (pose.value.scale <= fitTolerance) pose.value = fit;
          owned.value = pose.value.scale > 1;
          dismiss.value = false;
          down.value = { x: p.x, y: p.y };
        } else {
          pinch.value = { pose: pose.value, x: p.x, y: p.y, span: p.span };
          owned.value = true;
          dismiss.value = false;
          pulled.value = 0;
        }
        if (owned.value) manager.activate();
      })
      .onTouchesMove((e, manager) => {
        if (!e.allTouches.length) return;
        const p = contact(e.allTouches);
        const prev = last.value;
        if (!owned.value) {
          const dx = Math.abs(p.x - down.value.x);
          const dy = Math.abs(p.y - down.value.y);
          if (Math.max(dx, dy) < 8) return;
          if (dy < dx * 1.4) {
            if (dx < dy && Math.max(dx, dy) < 16) return;
            manager.fail();
            return;
          }
          dismiss.value = true;
          owned.value = true;
          manager.activate();
        }
        if (dismiss.value) {
          pulled.value = p.y - down.value.y;
        } else if (p.count > 1 && pinch.value.span > 0) {
          const start = pinch.value;
          pose.value = movePhoto(start.pose, start.pose.scale * p.span / start.span, start.x, start.y, p.x, p.y, viewport, aspect.value);
        } else if (prev.count === p.count) {
          pose.value = movePhoto(pose.value, pose.value.scale, prev.x, prev.y, p.x, p.y, viewport, aspect.value);
        }
        last.value = p;
      })
      .onTouchesUp((e, manager) => {
        const remaining = e.allTouches.filter(t => !e.changedTouches.some(up => up.id === t.id));
        if (remaining.length) {
          const p = contact(remaining);
          last.value = p;
          pinch.value = { pose: pose.value, x: p.x, y: p.y, span: p.span };
          return;
        }
        const dy = Math.abs(pulled.value);
        const dx = Math.abs(last.value.x - down.value.x);
        if (dismiss.value && dy > viewport.height * 0.17 && dy > dx * 1.4) runOnJS(onRequestClose)();
        if (owned.value) manager.end();
        else manager.fail();
      })
      .onTouchesCancelled((_, manager) => manager.fail())
      .onFinalize(() => {
        owned.value = false;
        dismiss.value = false;
        if (pulled.value) pulled.value = withTiming(0, settle);
        if (pose.value.scale > 1 && pose.value.scale <= fitTolerance) pose.value = withTiming(fit, settle);
      });
    const tap = () => Gesture.Tap().maxDistance(8).onTouchesDown((e, manager) => {
      if (e.numberOfTouches > 1) manager.fail();
    });
    const twice = tap().numberOfTaps(2).maxDelay(260).onEnd((e, success) => {
      'worklet';
      if (success) pose.value = withTiming(movePhoto(pose.value, pose.value.scale > fitTolerance ? 1 : 2.5,
        e.x, e.y, e.x, e.y, viewport, aspect.value), settle);
    });
    const once = tap().onEnd((_, success) => {
      'worklet';
      if (success) runOnJS(onSingleTap)();
    });
    return Gesture.Simultaneous(pan, Gesture.Exclusive(twice, once));
  }, [pager, viewport, onSingleTap, onRequestClose, pose, aspect, last, pinch, owned, dismiss, down, pulled]);

  const transform = useAnimatedStyle(() => ({
    transform: [{ translateX: pose.value.x }, { translateY: pose.value.y + pulled.value }, { scale: pose.value.scale }],
  }));
  const loaded = (event: ImageLoadEventData) => {
    if (event.source.width && event.source.height) aspect.value = event.source.width / event.source.height;
    setVisible(true);
  };
  const retry = () => {
    setThumbFailed(false);
    setFullFailed(false);
    setShowFull(true);
  };
  const failed = hasFull ? fullFailed : thumbFailed || !imageSrc.thumbUri;
  return (
    <View style={[styles.page, viewport]}>
      <GestureDetector gesture={gesture}>
        <View collapsable={false} style={StyleSheet.absoluteFill}>
          <Animated.View style={[StyleSheet.absoluteFill, transform]} pointerEvents="none">
            {!thumbFailed && imageSrc.thumbUri ? <Image
              source={{ uri: imageSrc.thumbUri, headers: imageSrc.headers }} recyclingKey={imageSrc.thumbUri}
              style={StyleSheet.absoluteFill} contentFit="contain" cachePolicy="disk" transition={0}
              onError={() => { setThumbFailed(true); if (active) setShowFull(true); }}
              onLoad={event => { if (fullLoaded.current !== imageSrc.uri) loaded(event); }} /> : null}
            {showFull && hasFull && !fullFailed ? <Image source={{ uri: imageSrc.uri, headers: imageSrc.headers }}
              recyclingKey={imageSrc.uri} style={fullStyle} contentFit="contain" cachePolicy="disk" transition={0}
              onError={() => setFullFailed(true)}
              onLoad={event => { fullLoaded.current = imageSrc.uri; loaded(event); }} /> : null}
          </Animated.View>
        </View>
      </GestureDetector>
      {active && failed ? (
        <Pressable onPress={retry} accessibilityRole="button" style={styles.retry}>
          <Text style={styles.retryText}>
            {visible ? t('photo.retryDetail') : `${t('photo.loadFailed')} · ${t('common.retry')}`}
          </Text>
        </Pressable>
      ) : !visible && <ActivityIndicator color="white" pointerEvents="none" />}
    </View>
  );
}

const styles = StyleSheet.create({
  page: { overflow: 'hidden', alignItems: 'center', justifyContent: 'center', backgroundColor: 'black' },
  retry: { backgroundColor: 'rgba(0,0,0,0.7)', paddingHorizontal: 16, paddingVertical: 12, borderRadius: 8 },
  retryText: { color: 'white' },
});
export default memo(PhotoGesturePage);
