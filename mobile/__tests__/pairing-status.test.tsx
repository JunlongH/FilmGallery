import React from 'react';
import { Button, PaperProvider, TextInput } from 'react-native-paper';
import TestRenderer, { act } from 'react-test-renderer';
import { t } from '../src/i18n';
const mockGet = jest.fn();
jest.mock('@react-navigation/native', () => ({ useNavigation: () => ({ goBack: jest.fn(), navigate: jest.fn() }) }));
jest.mock('../src/api/client', () => ({ api: { http: { get: (...args: any[]) => mockGet(...args), post: jest.fn() } }, saveAuthToken: jest.fn() }));
import PairingScreen from '../src/screens/settings/PairingScreen';

test('unconfigured remote server shows local setup guidance and refreshes to login', async () => {
  mockGet.mockResolvedValueOnce({ configured: false, can_setup: false }).mockResolvedValueOnce({ configured: true, can_setup: false });
  let screen!: TestRenderer.ReactTestRenderer;
  await act(async () => { screen = TestRenderer.create(<PaperProvider><PairingScreen /></PaperProvider>); });
  expect(screen.root.findAllByType(TextInput)).toHaveLength(0);
  const refresh = screen.root.findAllByType(Button).find(node => node.props.children === t('pair.refreshStatus'))!;
  expect(refresh).toBeDefined();
  await act(async () => { await refresh.props.onPress(); });
  expect(screen.root.findAllByType(TextInput)).toHaveLength(2);
  await act(async () => { screen.unmount(); });
});

test('legacy status without can_setup retains sign-in flow', async () => {
  mockGet.mockResolvedValueOnce({ configured: false });
  let screen!: TestRenderer.ReactTestRenderer;
  await act(async () => { screen = TestRenderer.create(<PaperProvider><PairingScreen /></PaperProvider>); });
  expect(screen.root.findAllByType(TextInput)).toHaveLength(2);
  await act(async () => { screen.unmount(); });
});
