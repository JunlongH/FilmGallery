import React from 'react';
import CachedImage from '../src/components/CachedImage';
import GridCell from '../src/components/digital/GridCell';
import { Switch } from 'react-native-paper';
import TestRenderer, { act } from 'react-test-renderer';
import { t } from '../src/i18n';
import { ApiContext } from '../src/context/ApiContext';
import RollDetailScreen from '../src/screens/timeline/RollDetailScreen';

const mockPhotos = [
  { id: 20, frame_number: 0 },
  { id: 21, frame_number: '2A', negative_rel_path: 'neg-21.jpg' },
  { id: 22, negative_rel_path: 'neg-22.jpg' },
];
jest.mock('../src/hooks/useApiQuery', () => ({
  useApiQuery: (key: string) => ({
    data: key.startsWith('rollPhotos:') ? mockPhotos : { title: 'Harbour', start_date: 'invalid' },
    refresh: jest.fn(),
  }),
}));
jest.mock('../src/components/CachedImage', () => () => null);

test('negative filtering keeps recorded and fallback frame labels but opens the viewer at the filtered position', () => {
  jest.useFakeTimers();
  const navigation = { navigate: jest.fn(), setOptions: jest.fn() };
  let tree!: TestRenderer.ReactTestRenderer;
  act(() => {
    tree = TestRenderer.create(
      <ApiContext.Provider value={{ baseUrl: 'http://gallery' } as any}>
        <RollDetailScreen route={{ params: { rollId: 7 } }} navigation={navigation} />
      </ApiContext.Provider>,
    );
  });
  const labels = () => tree.root.findAllByType(GridCell).map(cell => cell.props.label);
  expect(labels()).toEqual(['00', '2A', '03'].map(frame => t('roll.frame', { frame })));
  act(() => tree.root.findByType(Switch).props.onValueChange(true));
  expect(labels()).toEqual(['2A', '03'].map(frame => t('roll.frame', { frame })));
  const image = tree.root.findAllByType(CachedImage)[0];
  expect(image.props.contentFit).toBe('cover');
  expect(image.props.transition).toBe(0);
  act(() => {
    image.props.onLoad!({ source: { width: 600, height: 400 } } as any);
    jest.advanceTimersByTime(25);
  });
  const corrected = tree.root.findAllByType(GridCell)[0].props;
  expect(corrected.width / corrected.height).toBeCloseTo(1.5);
  const resizedImage = tree.root.findAllByType(CachedImage)[0];
  expect(resizedImage).not.toBe(image);
  expect(resizedImage.props.style).toEqual({ width: corrected.width, height: corrected.height });
  expect(labels()).toEqual(['2A', '03'].map(frame => t('roll.frame', { frame })));
  act(() => tree.root.findAllByType(GridCell)[1].props.onPress());
  expect(navigation.navigate).toHaveBeenCalledWith('PhotoView', {
    photo: mockPhotos[2], rollId: 7, photosKey: 'rollPhotos:7@http://gallery',
    initialIndex: 1, negativeOnly: true, viewMode: 'negative',
  });
  act(() => tree.unmount());
});

afterEach(() => jest.useRealTimers());

test('a liked tile uses the full image uncropped and falls back to the thumbnail on a load error', () => {
  const photo = { id: 17, rating: 1, full_rel_path: 'full.jpg', thumb_rel_path: 'thumb.jpg' };
  const report = jest.fn();
  let tree!: TestRenderer.ReactTestRenderer;
  act(() => { tree = TestRenderer.create(<GridCell photo={photo} baseUrl="http://gallery" width={360}
    height={240} reportImageSize={report} onPress={jest.fn()} />); });
  const image = () => tree.root.findByType(CachedImage);
  expect(image().props).toMatchObject({ uri: 'http://gallery/uploads/full.jpg', contentFit: 'contain' });
  act(() => image().props.onError!({ error: 'missing' } as any));
  expect(image().props).toMatchObject({ uri: 'http://gallery/uploads/thumb.jpg', contentFit: 'contain' });
  act(() => image().props.onLoad!({ source: { width: 300, height: 200 } } as any));
  expect(report).toHaveBeenCalledWith('http://gallery/uploads/thumb.jpg', 300, 200);
  act(() => tree.unmount());
});
