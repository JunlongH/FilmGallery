import { fetch as nativeFetch } from 'expo/fetch';
import { sendChatMessage } from '../src/api/aiApi';
import { t } from '../src/i18n';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('../src/api/client', () => ({ authHeaders: (headers: object) => ({ ...headers, Authorization: 'Bearer mock' }) }));

function response(chunks: Uint8Array[]) {
  const reader = {
    read: jest.fn(async () => chunks.length ? { value: chunks.shift(), done: false } : { done: true }),
    cancel: jest.fn(async () => {}),
    releaseLock: jest.fn(),
  };
  jest.mocked(nativeFetch).mockResolvedValue({
    ok: true, headers: { get: () => 'text/event-stream; charset=utf-8' }, body: { getReader: () => reader },
  } as any);
  return reader;
}

test('native chat delivers fragmented UTF-8, tool events and independent SSE records', async () => {
  const wire = ': ping\r\ndata: {"type":"tool_call","tool_call_id":"c"}\r\n\r\ndata: {"type":"text_delta",\r\ndata: "delta":"底片📷"}\r\n\r\ndata: [DONE]\r\n\r\n';
  const chunks = Array.from(new TextEncoder().encode(wire), byte => Uint8Array.of(byte));
  const reader = response(chunks);
  const events: any[] = [];
  const controller = new AbortController();
  await sendChatMessage('https://gallery', { message: 'hello', conversationId: 4 }, ev => events.push(ev), controller);
  expect(nativeFetch).toHaveBeenCalledWith('https://gallery/api/ai/chat', expect.objectContaining({
    method: 'POST', signal: controller.signal, credentials: 'include',
    headers: expect.objectContaining({ Authorization: 'Bearer mock', Accept: 'text/event-stream' }),
    body: JSON.stringify({ message: 'hello', conversation_id: 4 }),
  }));
  expect(events).toEqual([{ type: 'tool_call', tool_call_id: 'c' }, { type: 'text_delta', delta: '底片📷' }]);
  expect(reader.releaseLock).toHaveBeenCalled();
});

test('normalizes final event at EOF and reports partial or malformed responses', async () => {
  const onEvent = jest.fn();
  response([new TextEncoder().encode('data: {"type":"done"}')]);
  await sendChatMessage('https://gallery', { message: 'hello' }, onEvent);
  expect(onEvent).toHaveBeenCalledWith({ type: 'done' });
  response([new TextEncoder().encode('data: {"type":"text_delta","delta":"partial"}\n\n')]);
  await expect(sendChatMessage('https://gallery', { message: 'hello' }, onEvent)).rejects.toThrow(t('ai.interrupted'));
  response([new TextEncoder().encode('data: {incomplete')]);
  await expect(sendChatMessage('https://gallery', { message: 'hello' }, onEvent)).rejects.toThrow(t('ai.invalidStream'));
});
