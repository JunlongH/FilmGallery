import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import PhotoGesturePage, { PagerGestureContext } from '../src/screens/viewing/PhotoGesturePage';

let mockStyle: () => { transform: Array<Record<string, number>> };
jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  default: { View: require('react-native').View, createAnimatedComponent: (Component: any) => Component },
  useSharedValue: (value: any) => require('react').useRef({ value }).current,
  useAnimatedStyle: (read: typeof mockStyle) => { mockStyle = read; return {}; },
  cancelAnimation: jest.fn(),
  withTiming: (value: any) => value,
}));
jest.mock('react-native-worklets', () => ({ runOnJS: (callback: any) => callback }));
jest.mock('expo-image', () => ({ Image: () => null }));
jest.mock('react-native-gesture-handler', () => ({
  ...jest.requireActual('react-native-gesture-handler'),
  GestureDetector: ({ children }: { children: React.ReactNode }) => children,
}));

const point = (id: number, x: number, y = 350) => ({ id, x, y });
const touches = (all: ReturnType<typeof point>[], changed = all) => ({
  allTouches: all, changedTouches: changed, numberOfTouches: all.length,
});
const manager = { activate: jest.fn(), fail: jest.fn(), end: jest.fn() };
let tree: TestRenderer.ReactTestRenderer;
let pan: any;
let doubleTap: any;
let singleTap: any;
const close = jest.fn();

beforeEach(async () => {
  jest.clearAllMocks();
  await act(async () => {
    tree = TestRenderer.create(
      <PagerGestureContext.Provider value={Gesture.Native()}>
        <PhotoGesturePage active imageSrc={{ id: 9, uri: 'full.jpg' }} viewport={{ width: 400, height: 700 }}
          onSingleTap={jest.fn()} onRequestClose={close} />
      </PagerGestureContext.Provider>,
    );
  });
  [pan, doubleTap, singleTap] = tree.root.findByType(GestureDetector).props.gesture.toGestureArray().map((g: any) => g.handlers);
});
afterEach(async () => { await act(async () => tree.unmount()); });

test('a diagonal start followed by a horizontal swipe yields to paging', () => {
  pan.onTouchesDown(touches([point(0, 100, 100)]), manager);
  pan.onTouchesMove(touches([point(0, 108, 109)]), manager);
  expect(manager.activate).not.toHaveBeenCalled();
  pan.onTouchesMove(touches([point(0, 170, 120)]), manager);
  expect(manager.fail).toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
});

test('a vertical pull that turns sideways does not dismiss, a deliberate vertical pull does', () => {
  for (const x of [300, 100]) {
    pan.onTouchesDown(touches([point(0, 100, 100)]), manager);
    pan.onTouchesMove(touches([point(0, 100, 135)]), manager);
    pan.onTouchesMove(touches([point(0, x, 250)]), manager);
    pan.onTouchesUp(touches([point(0, x, 250)]), manager);
    pan.onFinalize();
    expect(close).toHaveBeenCalledTimes(x === 300 ? 0 : 1);
  }
});

test('pinch keeps its page after lifting a finger, then releases paging when zoomed back near fit', () => {
  const a = point(0, 150);
  const b = point(1, 250);
  pan.onTouchesDown(touches([a]), manager);
  pan.onTouchesDown(touches([a, b], [b]), manager);
  const left = point(0, 100);
  const right = point(1, 300);
  pan.onTouchesMove(touches([left, right]), manager);
  expect(mockStyle().transform[2].scale).toBe(2);
  pan.onTouchesUp(touches([left, right], [right]), manager);
  const moved = point(0, 120);
  pan.onTouchesMove(touches([moved]), manager);
  expect(mockStyle().transform[0].translateX).toBe(20);
  pan.onTouchesDown(touches([moved, right], [right]), manager);
  pan.onTouchesMove(touches([moved, point(1, 212)]), manager);
  expect(mockStyle().transform[2].scale).toBeCloseTo(1.0222);
  pan.onTouchesUp(touches([moved, point(1, 212)]), manager);
  pan.onFinalize();
  expect(mockStyle().transform[2].scale).toBe(1);
  manager.activate.mockClear();
  pan.onTouchesDown(touches([point(0, 240)]), manager);
  pan.onTouchesMove(touches([point(0, 140)]), manager);
  expect(manager.activate).not.toHaveBeenCalled();
  expect(manager.fail).toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
});

test('two fingers cannot toggle the controls or count as a tap towards double-tap zoom', () => {
  const pair = touches([point(0, 130), point(1, 270)]);
  doubleTap.onTouchesDown(pair, manager);
  singleTap.onTouchesDown(pair, manager);
  expect(manager.fail).toHaveBeenCalledTimes(2);
});
