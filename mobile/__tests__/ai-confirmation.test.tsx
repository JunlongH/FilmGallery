import React from 'react';
import { DeviceEventEmitter, FlatList, KeyboardAvoidingView, Modal, Platform, StyleSheet, TextInput, TouchableOpacity } from 'react-native';
import { Button, Provider as PaperProvider } from 'react-native-paper';
import TestRenderer, { act } from 'react-test-renderer';
import { ApiContext } from '../src/context/ApiContext';
import { t } from '../src/i18n';
const mockSend = jest.fn();
const mockConfirm = jest.fn();
jest.mock('../src/api/aiApi', () => ({ sendChatMessage: (...args: any[]) => mockSend(...args), confirmAIAction: (...args: any[]) => mockConfirm(...args) }));
jest.mock('react-native-markdown-display', () => { const { Text } = require('react-native'); return Text; });
import AIChatSheet from '../src/components/AIChatSheet';

test('mobile displays localized write summary, keeps raw args collapsed, and sends the user decision', async () => {
  mockSend.mockImplementation(async (_base: string, _input: any, onEvent: any) => {
    onEvent({ type: 'tool_call', tool_call_id: 'call-1', tool_name: 'set_photo_rating' });
    onEvent({ type: 'write_confirmation', tool_call_id: 'call-1', tool_name: 'set_photo_rating', confirmation_id: 'confirm-1', args: { photo_id: 8, rating: 5 } });
    await new Promise(() => {});
  });
  mockConfirm.mockResolvedValue(undefined);
  let screen!: TestRenderer.ReactTestRenderer;
  await act(async () => { screen = TestRenderer.create(<PaperProvider><ApiContext.Provider value={{ baseUrl: 'https://server' } as any}><AIChatSheet visible onClose={() => {}} /></ApiContext.Provider></PaperProvider>); });
  await act(async () => { screen.root.findByType(TextInput).props.onChangeText('rate photo'); });
  await act(async () => { screen.root.findByType(TextInput).props.onSubmitEditing(); await Promise.resolve(); });
  expect(screen.root.findAll(node => typeof node.props.children === 'string' && node.props.children.includes('照片')).length).toBeGreaterThan(0);
  expect(screen.root.findAll(node => typeof node.props.children === 'string' && node.props.children.includes('photo_id')).length).toBe(0);
  const rawToggle = screen.root.findAllByType(TouchableOpacity).find(node => node.findAll(child => child.props.children === '查看原始参数').length > 0)!;
  await act(async () => { rawToggle.props.onPress(); });
  expect(screen.root.findAll(node => typeof node.props.children === 'string' && node.props.children.includes('photo_id')).length).toBeGreaterThan(0);
  const allow = screen.root.findAllByType(Button).find(node => node.props.children === t('ai.allowWrite'))!;
  expect(allow).toBeDefined();
  await act(async () => { await allow.props.onPress(); });
  expect(mockConfirm).toHaveBeenCalledWith('https://server', 'confirm-1', 'confirmed');
  await act(async () => { screen.unmount(); });
});


test('closing a pending send allows reuse and late results cannot finish the next request', async () => {
  const requests: Array<{ onEvent: (event: any) => void; release: () => void; controller: AbortController }> = [];
  mockSend.mockImplementation((_base, _options, onEvent, controller) =>
    new Promise<void>(release => { requests.push({ onEvent, controller, release }); }));
  let screen!: TestRenderer.ReactTestRenderer;
  const render = (visible: boolean) => <PaperProvider><ApiContext.Provider value={{ baseUrl: 'https://server' } as any}>
    <AIChatSheet visible={visible} onClose={() => {}} /></ApiContext.Provider></PaperProvider>;
  await act(async () => { screen = TestRenderer.create(render(true)); });
  const input = () => screen.root.findByType(TextInput);
  const send = async (message: string) => {
    await act(async () => { input().props.onChangeText(message); });
    await act(async () => { input().props.onSubmitEditing(); input().props.onSubmitEditing(); });
  };
  await send('first');
  expect(requests).toHaveLength(1);
  expect(input().props.editable).toBe(false);
  await act(async () => { screen.root.findByType(Modal).props.onRequestClose(); screen.update(render(false)); });
  expect(requests[0].controller.signal.aborted).toBe(true);
  await act(async () => { screen.update(render(true)); });
  expect(input().props.editable).toBe(true);
  await send('second');
  await act(async () => {
    requests[0].onEvent({ type: 'text_delta', delta: 'stale' });
    requests[0].onEvent({ type: 'done' });
    requests[0].release();
  });
  expect(input().props.editable).toBe(false);
  await act(async () => {
    requests[1].onEvent({ type: 'text_delta', delta: 'fresh' });
    requests[1].release();
  });
  expect(input().props.editable).toBe(true);
  const history = screen.root.findByType(FlatList).props.data;
  expect(history[1]).toMatchObject({ isStreaming: false, content: '', error: t('ai.interrupted') });
  expect(history[3]).toMatchObject({ isStreaming: false, content: 'fresh' });
  await act(async () => { screen.unmount(); });
});

test('Android composer applies only the IME overlap remaining in the modal window', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android');
  let screen!: TestRenderer.ReactTestRenderer;
  try {
    await act(async () => { screen = TestRenderer.create(<PaperProvider><AIChatSheet visible onClose={() => {}} /></PaperProvider>); });
    const host = () => screen.root.findByType(KeyboardAvoidingView);
    const layout = async (height: number) => {
      await act(async () => { host().props.onLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 400, height } } }); });
    };
    const padding = () => StyleSheet.flatten(host().props.style).paddingBottom;
    await layout(800);
    await act(async () => { DeviceEventEmitter.emit('keyboardDidShow', { endCoordinates: { screenY: 500, screenX: 0, width: 400, height: 300 } }); });
    expect(padding()).toBe(300);
    await layout(600);
    expect(padding()).toBe(100);
    await layout(500);
    expect(padding()).toBe(0);
    await act(async () => { DeviceEventEmitter.emit('keyboardDidHide', { endCoordinates: { screenY: 800, height: 0 } }); });
    await layout(800);
    expect(padding()).toBe(0);
  } finally {
    await act(async () => { screen?.unmount(); });
    platform.restore();
  }
});
