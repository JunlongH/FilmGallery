import { fetch as nativeFetch } from 'expo/fetch';
import { t } from '../i18n';
import { authHeaders } from './client';

export interface AIConfig {
  [key: string]: unknown;
}

export interface ChatContext {
  [key: string]: unknown;
}

export interface SendChatOptions {
  message: string;
  conversationId?: number;
  context?: ChatContext;
}

export type ChatEvent = Record<string, unknown>;

export async function getAIConfig(apiBase: string): Promise<AIConfig> {
  const res = await fetch(`${apiBase}/api/ai/config`, { headers: authHeaders(), credentials: 'include' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function updateAIConfig(apiBase: string, patch: AIConfig): Promise<AIConfig> {
  const res = await fetch(`${apiBase}/api/ai/config`, {
    method: 'PUT',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    credentials: 'include',
    body: JSON.stringify(patch),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function testAIConnection(apiBase: string): Promise<any> {
  const res = await fetch(`${apiBase}/api/ai/config/test`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    credentials: 'include',
    body: JSON.stringify({}),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function getAIModels(apiBase: string): Promise<any> {
  const res = await fetch(`${apiBase}/api/ai/config/models`, { headers: authHeaders(), credentials: 'include' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function getConversations(apiBase: string): Promise<any[]> {
  const res = await fetch(`${apiBase}/api/ai/conversations`, { headers: authHeaders(), credentials: 'include' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function deleteConversation(apiBase: string, id: number | string): Promise<any> {
  const res = await fetch(`${apiBase}/api/ai/conversations/${id}`, { method: 'DELETE', headers: authHeaders(), credentials: 'include' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function confirmAIAction(apiBase: string, confirmationId: string, decision: 'confirmed' | 'rejected'): Promise<void> {
  const res = await fetch(`${apiBase}/api/ai/confirm/${encodeURIComponent(confirmationId)}`, {
    method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }),
    credentials: 'include', body: JSON.stringify({ decision }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

export async function sendChatMessage(
  apiBase: string,
  { message, conversationId, context }: SendChatOptions,
  onEvent: (event: ChatEvent) => void,
  abortController?: AbortController
): Promise<void> {
  const signal = abortController?.signal;
  const response = await nativeFetch(`${apiBase}/api/ai/chat`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json', Accept: 'text/event-stream' }),
    credentials: 'include',
    body: JSON.stringify({ message, conversation_id: conversationId, context }),
    signal,
  });
  if (!response.ok) {
    const details = await response.json().catch(() => null);
    throw new Error(details?.error || details?.message || `HTTP ${response.status}`);
  }
  if (!response.headers.get('content-type')?.toLowerCase().startsWith('text/event-stream') || !response.body) {
    throw new Error(t('ai.invalidStream'));
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let data: string[] = [];
  const dispatch = () => {
    const payload = data.join('\n');
    data = [];
    if (!payload) return false;
    if (payload === '[DONE]') return true;
    let event: ChatEvent;
    try {
      event = JSON.parse(payload);
    } catch {
      throw new Error(t('ai.invalidStream'));
    }
    if (typeof event?.type !== 'string') throw new Error(t('ai.invalidStream'));
    onEvent(event);
    return event.type === 'done' || event.type === 'error';
  };
  try {
    while (!signal?.aborted) {
      const { value, done } = await reader.read();
      if (signal?.aborted) return;
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      // A final record can be followed immediately by EOF.
      if (done) buffer += '\n\n';
      let next: number;
      while ((next = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, next).replace(/\r$/, '');
        buffer = buffer.slice(next + 1);
        if (!line) {
          if (dispatch()) return;
        } else if (line === 'data' || line.startsWith('data:')) {
          data.push(line.slice(5).replace(/^ /, ''));
        }
      }
      if (done) throw new Error(t('ai.interrupted'));
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
