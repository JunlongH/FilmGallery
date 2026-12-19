import React from 'react';
import { View } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import ImageView from 'react-native-image-viewing';

test('a partly dragged or reversed page does not switch the active photo', () => {
  const changed = jest.fn();
  const images = Array.from({ length: 6 }, (_, i) => ({ uri: String(i) }));
  let list: any;
  let tree!: TestRenderer.ReactTestRenderer;
  act(() => {
    tree = TestRenderer.create(<ImageView images={images} imageIndex={4} visible embedded
      viewport={{ width: 400, height: 800 }} onRequestClose={jest.fn()} onImageIndexChange={changed}
      wrapPager={element => { list = element.props; return <View />; }} />);
  });
  const event = (page: number) => ({ nativeEvent: { contentOffset: { x: page * 400 } } });
  const scroll = (page: number) => act(() => list.onScroll(event(page)));
  const settle = (page: number) => act(() => list.onMomentumScrollEnd(event(page)));
  scroll(0);
  expect(changed.mock.calls).toEqual([[4]]);
  scroll(4);
  act(() => list.onScrollBeginDrag());
  scroll(4.7);
  scroll(4.25);
  settle(4);
  expect(changed.mock.calls).toEqual([[4]]);
  scroll(4.8);
  settle(5);
  settle(5.6);
  scroll(4.4);
  settle(4);
  expect(changed.mock.calls).toEqual([[4], [5], [4]]);
  act(() => tree.unmount());
});
