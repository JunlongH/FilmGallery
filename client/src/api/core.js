/**
 * API Client - Core utilities and configuration
 * 
 * Provides base URL, fetch helpers, and common upload functions.
 */

// Prefer 127.0.0.1 over localhost to avoid potential IPv6 issues in packaged builds
// In Electron production, use the API_BASE exposed by preload, otherwise fallback to localhost for dev
export const API_BASE = (typeof window !== 'undefined' && window.__electron?.API_BASE) 
  ? window.__electron.API_BASE 
  : (process.env.REACT_APP_API_BASE || 'http://127.0.0.1:4000');

// ============================================================================
// Account login session token (remote mode)
// ============================================================================
// When the desktop client connects to a REMOTE server (non-loopback), the
// The server returns a persistent bearer session after username/password login.
// It is persisted locally for convenience and cleared on a 401 response.

const authStorageKey = (base) => `__fg_auth_token:${encodeURIComponent(base.replace(/\/+$/, ''))}`;
const authSessionKey = (base) => `__fg_auth_session:${encodeURIComponent(base.replace(/\/+$/, ''))}`;
const createSessionId = () => {
  try { return window.crypto.randomUUID(); } catch {}
  try { const bytes = new Uint8Array(16); window.crypto.getRandomValues(bytes); return Array.from(bytes, value => value.toString(16).padStart(2, '0')).join(''); } catch {}
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
};
let _authBase = getApiBase().replace(/\/+$/, '');

let _authToken = (() => {
  try {
    // Legacy sessions did not record their server and cannot be migrated safely.
    localStorage.removeItem('__fg_auth_token');
    return localStorage.getItem(authStorageKey(getApiBase())) || null;
  }
  catch { return null; }
})();
let _authSessionId = (() => {
  if (!_authToken) return null;
  try {
    const key = authSessionKey(getApiBase());
    const saved = localStorage.getItem(key);
    if (saved) return saved;
    const created = createSessionId();
    localStorage.setItem(key, created);
    return created;
  } catch { return createSessionId(); }
})();

// Keep the Electron main process in sync so subresource requests (<img> etc.)
// to the API origin can carry the bearer session. No-op in plain browsers.
const syncMainAuthToken = (token) => {
  try { window.__electron?.setAuthToken?.(token || null, getApiBase()); } catch { /* no bridge */ }
};
syncMainAuthToken(_authToken);

let _onUnauthorized = null;

// A few legacy UI modules still call window.fetch directly. Install one small
// same-API guard so those requests cannot bypass the account session. External
// map/geocoding requests are left untouched, preventing bearer-token leakage.
if (typeof window !== 'undefined' && !window.__fgAuthFetchInstalled) {
  const nativeFetch = window.fetch.bind(window);
  window.fetch = (input, init = {}) => {
    let requestUrl = '';
    try {
      requestUrl = new URL(typeof input === 'string' ? input : input.url, window.location.href).href;
      const apiUrl = new URL(getApiBase(), window.location.href);
      const apiOrigin = apiUrl.origin;
      const target = new URL(requestUrl);
      const prefix = apiUrl.pathname.replace(/\/+$/, '');
      const isApiRequest = target.origin === apiOrigin &&
        (target.pathname.startsWith(`${prefix}/api/`) || target.pathname.startsWith(`${prefix}/uploads/`));
      if (!isApiRequest) return nativeFetch(input, init);
      const headers = new Headers(init.headers || (typeof input !== 'string' ? input.headers : undefined));
      const session = getAuthToken();
      if (session) headers.set('Authorization', `Bearer ${session}`);
      return nativeFetch(input, { ...init, credentials: init.credentials || 'include', headers }).then(response => {
        if (response.status === 401 && session && session === getAuthToken() && getApiBase().replace(/\/+$/, '') === apiUrl.href.replace(/\/+$/, '')) {
          _onUnauthorized?.();
        }
        return response;
      });
    } catch {
      return nativeFetch(input, init);
    }
  };
  window.__fgAuthFetchInstalled = true;
}

export function setAuthToken(token) {
  const previousToken = _authToken;
  const previousBase = _authBase;
  _authBase = getApiBase().replace(/\/+$/, '');
  _authToken = token || null;
  try {
    const key = authStorageKey(getApiBase());
    if (token) localStorage.setItem(key, token);
    else localStorage.removeItem(key);
  } catch { /* sandboxed storage */ }
  if (_authToken) {
    if (_authToken !== previousToken || _authBase !== previousBase || !_authSessionId) _authSessionId = createSessionId();
    try { localStorage.setItem(authSessionKey(getApiBase()), _authSessionId); } catch { /* sandboxed storage */ }
  } else {
    _authSessionId = null;
    try { localStorage.removeItem(authSessionKey(getApiBase())); } catch { /* sandboxed storage */ }
  }
  syncMainAuthToken(token);
  if ((previousToken !== _authToken || previousBase !== _authBase) && typeof window !== 'undefined') {
    window.dispatchEvent(new Event('fg-auth-token-changed'));
  }
}

export function getAuthToken() { return _authBase === getApiBase().replace(/\/+$/, '') ? _authToken : null; }
export function getAuthSessionId() { return _authBase === getApiBase().replace(/\/+$/, '') ? _authSessionId : null; }
export function clearAuthToken() { setAuthToken(null); }

export function setOnUnauthorized(fn) {
  _onUnauthorized = typeof fn === 'function' ? fn : null;
}

function withAuthHeaders(headers = {}) {
  const token = getAuthToken();
  if (!token) return headers;
  return { ...headers, Authorization: `Bearer ${token}` };
}

export async function authFetch(input, opts = {}) {
  const absolute = /^[a-z][a-z\d+.-]*:/i.test(input) || input.startsWith('//');
  const url = absolute ? input : `${getApiBase()}${input}`;
  const apiUrl = new URL(getApiBase(), window.location.href);
  const target = new URL(url, window.location.href);
  const prefix = apiUrl.pathname.replace(/\/+$/, '');
  const belongsToApi = target.origin === apiUrl.origin &&
    (target.pathname.startsWith(`${prefix}/api/`) || target.pathname.startsWith(`${prefix}/uploads/`));
  const response = await fetch(url, {
    credentials: 'include',
    ...opts,
    headers: belongsToApi ? withAuthHeaders(opts.headers || {}) : (opts.headers || {}),
  });
  return response;
}

export function isRemoteMode() {
  const base = getApiBase();
  return !/127\.0\.0\.1|localhost|\[::1\]/.test(base);
}

/**
 * Get current API_BASE (may change in hybrid mode after initial load)
 * Use this for runtime requests to ensure we use the latest configured server
 */
export function getApiBase() {
  if (typeof window !== 'undefined' && window.__electron?.API_BASE) {
    return window.__electron.API_BASE;
  }
  return API_BASE;
}

// ============================================================================
// Global Image Cache Buster
// ============================================================================

/**
 * Global cache-buster version.
 * When incremented, all image URLs generated by buildUploadUrl will include
 * a new `_cb=` query parameter, forcing the browser to bypass its HTTP cache
 * (even for resources marked immutable/max-age=1y).
 *
 * Persisted to sessionStorage so it survives soft navigations but resets on
 * new sessions (when the app/window restarts the server may have changed files).
 */
let _cacheBusterVersion = (() => {
  try {
    return parseInt(sessionStorage.getItem('__fg_cb') || '0', 10) || 0;
  } catch { return 0; }
})();

/**
 * Increment the global cache-buster, causing every subsequent buildUploadUrl
 * call to produce a new URL that the browser has never cached.
 * @returns {number} The new version
 */
export function bustImageCache() {
  _cacheBusterVersion = Date.now();
  try { sessionStorage.setItem('__fg_cb', String(_cacheBusterVersion)); } catch {}
  // Dispatch a custom event so React components can re-render with new URLs
  // （当前无监听者；保留作为未来非查询驱动组件的扩展点）
  window.dispatchEvent(new CustomEvent('fg-cache-bust', { detail: _cacheBusterVersion }));
  return _cacheBusterVersion;
}

/**
 * Build an absolute URL for an uploaded file value stored in the DB.
 * Uses dynamic API_BASE for hybrid mode support.
 * Automatically appends a cache-buster query param when active.
 */
export function buildUploadUrl(pathOrUrl) {
  const apiBase = getApiBase();
  if (!pathOrUrl) return null;
  pathOrUrl = String(pathOrUrl).replace(/\\/g, '/');
  let url;
  // already absolute URL
  if (pathOrUrl.startsWith('http://') || pathOrUrl.startsWith('https://')) {
    url = pathOrUrl;
  }
  // leading slash -> relative to API_BASE
  else if (pathOrUrl.startsWith('/')) {
    url = `${apiBase}${pathOrUrl}`;
  }
  // contains 'uploads' somewhere (e.g. Windows full path like D:\...\uploads\rolls\...)
  else {
    const lower = pathOrUrl.toLowerCase();
    const idx = lower.indexOf('uploads');
    if (idx !== -1) {
      // extract from 'uploads' onward and normalize slashes
      const sub = pathOrUrl.slice(idx).replace(/\\/g, '/').replace(/^\/+/, '');
      url = `${apiBase}/${sub}`;
    }
    // default: assume value is relative inside uploads (e.g. 'rolls/..')
    else {
      url = `${apiBase}/uploads/${pathOrUrl.replace(/^\/+/, '')}`;
    }
  }

  // Append global cache-buster if active
  if (_cacheBusterVersion > 0) {
    const sep = url.includes('?') ? '&' : '?';
    url += `${sep}_cb=${_cacheBusterVersion}`;
  }
  return url;
}

/**
 * Generic JSON fetch wrapper
 * Uses dynamic API_BASE to support runtime server switching.
 * Throws on non-2xx responses (parsing server `error`/`message` when present)
 * so callers and React Query can distinguish success from failure.
 */
export async function jsonFetch(url, opts = {}) {
  const apiBase = getApiBase();
  const authedOpts = getAuthToken()
    ? { ...opts, headers: withAuthHeaders(opts.headers) }
    : opts;
  const r = await fetch(`${apiBase}${url}`, { credentials: 'include', ...authedOpts });
  const text = await r.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = undefined; }
  if (!r.ok) {
    const serverMsg = parsed && (parsed.error || parsed.message);
    const msg = (typeof serverMsg === 'string' && serverMsg) || `HTTP ${r.status} ${r.statusText || ''}`.trim();
    const err = new Error(msg || `HTTP ${r.status}`);
    err.status = r.status;
    if (parsed !== undefined) err.body = parsed;
    throw err;
  }
  return parsed !== undefined ? parsed : text;
}

/**
 * POST JSON data
 */
export async function postJson(url, data) {
  return jsonFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data)
  });
}

/**
 * POST JSON data and return the response as a Blob.
 * For endpoints that answer with binary payloads (image/jpeg etc.).
 * Error handling mirrors jsonFetch: non-2xx responses are parsed for
 * server `error`/`message` and thrown.
 */
export async function postForBlob(url, data, options = {}) {
  const { signal } = options;
  const apiBase = getApiBase();
  const r = await fetch(`${apiBase}${url}`, {
    method: 'POST',
    headers: withAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(data),
    signal,
    credentials: 'include'
  });
  if (!r.ok) {
    const text = await r.text();
    let parsed;
    try { parsed = JSON.parse(text); } catch { parsed = undefined; }
    const serverMsg = parsed && (parsed.error || parsed.message);
    const msg = (typeof serverMsg === 'string' && serverMsg) || `HTTP ${r.status} ${r.statusText || ''}`.trim();
    const err = new Error(msg || `HTTP ${r.status}`);
    err.status = r.status;
    if (parsed !== undefined) err.body = parsed;
    throw err;
  }
  return r.blob();
}

/**
 * PUT JSON data
 */
export async function putJson(url, data) {
  return jsonFetch(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data)
  });
}

/**
 * DELETE request
 */
export async function deleteRequest(url) {
  return jsonFetch(url, { method: 'DELETE' });
}

/**
 * Upload file with progress support using XMLHttpRequest
 * @param {string} url - API endpoint path
 * @param {FormData} formData - Form data to upload
 * @param {function} onProgress - Progress callback (0-100)
 * @param {object} options - Optional settings
 * @param {number} options.timeout - Timeout in ms (default: 5 minutes)
 */
export function uploadWithProgress(url, formData, onProgress, options = {}) {
  const { timeout = 5 * 60 * 1000 } = options; // 5 minutes default
  
  // Get current API_BASE (may have changed since module load in hybrid mode)
  const apiBase = (typeof window !== 'undefined' && window.__electron?.API_BASE) 
    ? window.__electron.API_BASE 
    : API_BASE;
  
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${apiBase}${url}`);
    xhr.withCredentials = true;
    if (getAuthToken()) xhr.setRequestHeader('Authorization', `Bearer ${getAuthToken()}`);
    xhr.timeout = timeout;
    
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try { resolve(JSON.parse(xhr.responseText)); } 
        catch(e) { resolve(xhr.responseText); }
      } else {
        let body;
        try { body = JSON.parse(xhr.responseText); } catch (_) { /* Non-JSON response. */ }
        const message = typeof body?.error === 'string' ? body.error : typeof body?.message === 'string' ? body.message : xhr.statusText || `HTTP ${xhr.status}`;
        const detail = body?.details ?? body?.detail;
        const extra = detail == null ? '' : typeof detail === 'string' ? detail : JSON.stringify(detail, null, 2);
        const error = new Error(message + (extra && extra !== message ? `\n\n${extra}` : ''));
        error.status = xhr.status;
        error.details = detail;
        console.error('[Upload] Failed:', xhr.status, xhr.responseText);
        reject(error);
      }
    };
    
    xhr.onerror = () => {
      console.error('[Upload] Network error - API_BASE:', apiBase, 'URL:', url);
      reject(new Error('Network error: Failed to connect to server'));
    };
    
    xhr.ontimeout = () => {
      console.error('[Upload] Timeout - API_BASE:', apiBase, 'URL:', url);
      reject(new Error('Upload timeout: Request took too long'));
    };
    
    if (xhr.upload && onProgress) {
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable) {
          onProgress(Math.round(ev.loaded / ev.total * 100));
        }
      };
    }
    xhr.send(formData);
  });
}

/**
 * Upload files to temporary storage for preview
 */
export async function uploadTmpFiles(files, onProgress) {
  const fd = new FormData();
  files.forEach(f => fd.append('files', f));
  return uploadWithProgress('/api/uploads', fd, onProgress);
}

/**
 * Build query string from params object
 * Filters out React Query context properties that may be passed when used as queryFn
 */
export function buildQueryString(params) {
  if (!params || typeof params !== 'object') return '';
  
  // React Query context properties to filter out
  const REACT_QUERY_PROPS = new Set(['client', 'queryKey', 'signal', 'meta', 'pageParam', 'direction']);
  
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    // Skip React Query internal properties
    if (REACT_QUERY_PROPS.has(key)) continue;
    // Skip undefined/null/empty values
    if (value !== undefined && value !== null && value !== '') {
      qs.append(key, value);
    }
  }
  const str = qs.toString();
  return str ? `?${str}` : '';
}
