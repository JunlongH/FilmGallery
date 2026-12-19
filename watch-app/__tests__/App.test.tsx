/**
 * @format
 */

import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import App from '../App';

jest.mock('../src/services/api', () => ({ api: {
  setOnUnauthorized: jest.fn(), loadServerURL: jest.fn().mockResolvedValue('https://example.invalid'),
  loadAuthToken: jest.fn().mockResolvedValue(undefined), getRandomPhotos: jest.fn().mockResolvedValue([]),
} }));
jest.mock('../src/services/location', () => ({ startLocationWatch: jest.fn().mockResolvedValue(undefined) }));

test('renders correctly', async () => {
  let tree: ReactTestRenderer.ReactTestRenderer;
  await ReactTestRenderer.act(async () => {
    tree = ReactTestRenderer.create(<App />);
    await Promise.resolve();
  });
  await ReactTestRenderer.act(async () => { tree.unmount(); });
});
