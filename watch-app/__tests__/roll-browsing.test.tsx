import React from 'react';
import { TouchableOpacity } from 'react-native';
import { act, create } from 'react-test-renderer';
import MyRollsScreen from '../src/screens/MyRollsScreen';
import RollDetailScreen from '../src/screens/RollDetailScreen';
const mockRolls = jest.fn();
const mockPhotos = jest.fn();
const mockRoute = { params: { roll: { id: 1, title: 'Roll' } } };
let mockFocus: () => (() => void) | void;
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: jest.fn() }),
  useRoute: () => mockRoute,
  useFocusEffect: (fn: typeof mockFocus) => { mockFocus = fn; require('react').useEffect(() => fn(), [fn]); },
}));
jest.mock('../src/services/api', () => ({ api: {
  getRolls: (...args: unknown[]) => mockRolls(...args),
  getPhotosByRoll: (...args: unknown[]) => mockPhotos(...args),
  getImageURL: () => '', getAuthToken: () => '',
} }));
const retry = (tree: any) => tree.root.findAllByType(TouchableOpacity).find((node: any) => node.findAll((child: any) => typeof child.props.children === 'string' && child.props.children.includes('Retry')).length > 0);
beforeEach(() => { mockRolls.mockReset(); mockPhotos.mockReset(); jest.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => jest.restoreAllMocks());
test('list retries failure and refreshes on focus without clearing visible rolls', async () => {
  mockRolls.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([{ id: 1, title: 'First' }]);
  let tree: any;
  await act(async () => { tree = create(<MyRollsScreen />); await Promise.resolve(); });
  expect(retry(tree)).toBeDefined();
  await act(async () => { await retry(tree).props.onPress(); });
  expect(JSON.stringify(tree.toJSON())).toContain('First');
  let finish!: (value: any) => void;
  mockRolls.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await act(async () => { mockFocus(); await Promise.resolve(); });
  expect(JSON.stringify(tree.toJSON())).toContain('First');
  await act(async () => { finish([{ id: 1, title: 'Updated' }]); await Promise.resolve(); });
  expect(JSON.stringify(tree.toJSON())).toContain('Updated');
  await act(async () => { tree.unmount(); });
});
test('detail retries in place after a failed load', async () => {
  mockPhotos.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([{ id: 5, roll_id: 1 }]);
  let tree: any;
  await act(async () => { tree = create(<RollDetailScreen />); await Promise.resolve(); });
  expect(retry(tree)).toBeDefined();
  await act(async () => { await retry(tree).props.onPress(); });
  expect(mockPhotos).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(tree.toJSON())).not.toContain('offline');
  await act(async () => { tree.unmount(); });
});

