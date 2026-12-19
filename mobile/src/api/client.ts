import { createApiClient, type ApiClient } from '@filmgallery/api-client';
import * as SecureStore from 'expo-secure-store';
import { invalidateQueries } from './queryCache';

export interface ApiErrorInfo {
  message: string;
  status?: number;
}

type ErrorListener = (info: ApiErrorInfo) => void;

const errorListeners = new Set<ErrorListener>();
let lastNotifyAt = 0;
let lastMessage = '';

const NOTIFY_INTERVAL_MS = 4000;

export function subscribeApiErrors(cb: ErrorListener): () => void {
  errorListeners.add(cb);
  return () => {
    errorListeners.delete(cb);
  };
}

function notifyError(err: any): void {
  const info: ApiErrorInfo = { message: err && (err as Error).message, status: (err as any)?.status };
  console.log('API_ERROR', info);
  const now = Date.now();
  if (info.message === lastMessage && now - lastNotifyAt < NOTIFY_INTERVAL_MS) return;
  lastMessage = info.message;
  lastNotifyAt = now;
  errorListeners.forEach((cb) => {
    try {
      cb(info);
    } catch {
      // listener must not break the client
    }
  });
}

// ============================================================================
// Phase 2B #1 — Auth token persistence
// ============================================================================
// The token survives configureApi() re-creation because we remember it in a
// closure variable and re-apply on every reconfigure. Persisted in
// expo-secure-store (Android Keystore / iOS Keychain).

const TOKEN_KEY = 'auth_token';
let _pendingToken: string | null = null;
let authRevision = 0;
const authListeners = new Set<() => void>();
export const getAuthRevision = () => authRevision;
export function subscribeAuthChanges(listener: () => void) {
  authListeners.add(listener);
  return () => { authListeners.delete(listener); };
}
function rememberToken(token: string | null) {
  if (_pendingToken === token) return;
  _pendingToken = token;
  authRevision += 1;
  authListeners.forEach(listener => listener());
}
let _onUnauthorizedCb: (() => void) | null = null;

function applyAuth(client: ApiClient) {
  if (_pendingToken) client.setAuthToken(_pendingToken);
  if (_onUnauthorizedCb) client.setOnUnauthorized(_onUnauthorizedCb);
}

// App restores the configured server URL before showing screens.
let _client: ApiClient = createApiClient({ baseUrl: 'https://filmgallery.cloud', timeout: 5000, onError: notifyError });

export function configureApi(
  primaryUrl: string,
  secondaryUrl?: string | null,
  opts?: { retry?: { maxRetries?: number; delayMs?: number; backoff?: 'linear' | 'fixed' } },
): void {
  _client = createApiClient({
    baseUrl: primaryUrl || '',
    backupUrl: secondaryUrl || undefined,
    failover: !!secondaryUrl,
    timeout: 5000,
    onError: notifyError,
    retry: opts?.retry ?? { maxRetries: 2, delayMs: 1000, backoff: 'linear' },
  });
  // Re-apply auth token + 401 hook after client re-creation.
  applyAuth(_client);
}

export const api: ApiClient = new Proxy({} as ApiClient, {
  get: (_target, prop) => Reflect.get(_client, prop),
});

export const getDeletedPhotos = (mode: 'film' | 'digital', page: number, pageSize: number) =>
  api.http.get('/api/photos', { deleted: 'only', mode, page, pageSize });

export const restorePhotos = (photoIds: Array<number | string>) =>
  api.http.post('/api/photos/restore-batch', { photo_ids: photoIds });

// --- Auth token API ---

export async function loadAuthToken(): Promise<string | null> {
  try {
    const token = await SecureStore.getItemAsync(TOKEN_KEY);
    if (token) _client.setAuthToken(token);
    else _client.clearAuthToken();
    rememberToken(token);
    return _pendingToken;
  } catch {
    return null;
  }
}

export async function saveAuthToken(token: string): Promise<void> {
  _client.setAuthToken(token);
  rememberToken(token);
  invalidateQueries();
  try {
    await SecureStore.setItemAsync(TOKEN_KEY, token);
  } catch { /* best-effort */ }
}

export async function clearAuthToken(): Promise<void> {
  _client.clearAuthToken();
  rememberToken(null);
  invalidateQueries();
  try {
    await SecureStore.deleteItemAsync(TOKEN_KEY);
  } catch { /* best-effort */ }
}

export function getAuthToken(): string | null {
  return _pendingToken;
}

export function authHeaders(headers: Record<string, string> = {}): Record<string, string> {
  return _pendingToken ? { ...headers, Authorization: `Bearer ${_pendingToken}` } : headers;
}

export function setApiOnUnauthorized(cb: () => void): void {
  _onUnauthorizedCb = cb;
  _client.setOnUnauthorized(cb);
}
