import { getApiBase, getAuthToken, getAuthSessionId } from '../api/core';

const registries = new Set();
let epoch = 0;
const storagePrefix = '__fg_background_jobs:';
const localSnapshotPrefix = '__fg_local_job:';
const optionsPrefix = '__fg_background_options:';
const recipeDbName = 'filmgallery-background-recipes';
const recipeStoreName = 'recipes';
let recipeDbPromise;

function openRecipeDb() {
  if (typeof indexedDB === 'undefined') return Promise.reject(new Error('IndexedDB unavailable'));
  if (recipeDbPromise) return recipeDbPromise;
  recipeDbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(recipeDbName, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(recipeStoreName);
    request.onsuccess = () => { const db = request.result; db.onversionchange = () => { db.close(); recipeDbPromise = null; }; resolve(db); };
    request.onerror = () => reject(request.error || new Error('IndexedDB open failed'));
  }).catch(error => { recipeDbPromise = null; throw error; });
  return recipeDbPromise;
}
export async function saveLocalJobRecipe(recipe) {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const db = await openRecipeDb();
  await new Promise((resolve, reject) => {
    const transaction = db.transaction(recipeStoreName, 'readwrite');
    transaction.objectStore(recipeStoreName).add(recipe, id);
    transaction.oncomplete = resolve;
    transaction.onabort = transaction.onerror = () => reject(transaction.error || new Error('Recipe transaction failed'));
  });
  return id;
}
export async function getLocalJobRecipe(id) {
  if (!id) return null;
  const db = await openRecipeDb();
  return new Promise((resolve, reject) => {
    const request = db.transaction(recipeStoreName).objectStore(recipeStoreName).get(id);
    request.onsuccess = () => resolve(request.result || null); request.onerror = () => reject(request.error);
  });
}
export async function deleteLocalJobRecipe(id) {
  if (!id || typeof indexedDB === 'undefined') return;
  const db = await openRecipeDb();
  await new Promise((resolve, reject) => {
    const transaction = db.transaction(recipeStoreName, 'readwrite');
    transaction.objectStore(recipeStoreName).delete(id);
    transaction.oncomplete = resolve;
    transaction.onabort = transaction.onerror = () => reject(transaction.error || new Error('Recipe deletion failed'));
  });
}

function clearPersistedJobs() {
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (key?.startsWith(localSnapshotPrefix)) {
        try { deleteLocalJobRecipe(JSON.parse(localStorage.getItem(key))?.recipeKey).catch(() => {}); } catch { /* invalid record */ }
      }
      if (key?.startsWith(storagePrefix) || key?.startsWith(localSnapshotPrefix) || key?.startsWith(optionsPrefix) || key?.startsWith('__fg_local_download:')) localStorage.removeItem(key);
    }
  } catch { /* storage may be unavailable */ }
}

const localSnapshotKey = (namespace, rollId) =>
  `${localSnapshotPrefix}${namespace}:${encodeURIComponent(getApiBase().replace(/\/+$/, ''))}:${getAuthSessionId() || 'anonymous'}:${String(rollId)}`;

export function saveLocalJobSnapshot(namespace, rollId, snapshot) {
  try { localStorage.setItem(localSnapshotKey(namespace, rollId), JSON.stringify(snapshot)); return true; } catch { return false; }
}
export function getLocalJobSnapshot(namespace, rollId) {
  try { const raw = localStorage.getItem(localSnapshotKey(namespace, rollId)); return raw ? JSON.parse(raw) : null; } catch { return null; }
}
export function deleteLocalJobSnapshot(namespace, rollId) {
  try { localStorage.removeItem(localSnapshotKey(namespace, rollId)); } catch { /* best effort */ }
}
const optionsKey = namespace => `${optionsPrefix}${namespace}`;
const currentScope = () => `${getApiBase().replace(/\/+$/, '')}|${getAuthSessionId() || 'anonymous'}`;
export function saveJobOptions(namespace, rollId, jobId, options) {
  try {
    const key = optionsKey(namespace);
    const records = JSON.parse(localStorage.getItem(key) || '[]').filter(item => !(item.scope === currentScope() && String(item.rollId) === String(rollId)));
    records.push({ scope: currentScope(), rollId: String(rollId), jobId, options });
    localStorage.setItem(key, JSON.stringify(records));
  } catch { /* best effort */ }
}
export function getJobOptions(namespace, rollId, jobId) {
  try {
    const records = JSON.parse(localStorage.getItem(optionsKey(namespace)) || '[]');
    return records.find(item => item.scope === currentScope() && String(item.rollId) === String(rollId) && item.jobId === jobId)?.options || null;
  } catch { return null; }
}
export function deleteJobOptions(namespace, rollId) {
  try {
    const key = optionsKey(namespace);
    const records = JSON.parse(localStorage.getItem(key) || '[]').filter(item => !(item.scope === currentScope() && String(item.rollId) === String(rollId)));
    if (records.length) localStorage.setItem(key, JSON.stringify(records)); else localStorage.removeItem(key);
  } catch { /* best effort */ }
}

export function jobKey(rollId) {
  return JSON.stringify([getApiBase(), getAuthToken(), epoch, String(rollId)]);
}

export function createJobRegistry(namespace) {
  const jobs = new Map();
  const storageKey = namespace ? `${storagePrefix}${namespace}` : null;
  let hydrated = '';
  const scope = currentScope;
  const hydrate = () => {
    if (!storageKey || typeof window === 'undefined') return;
    const current = scope();
    if (hydrated === current) return;
    hydrated = current;
    try {
      for (const item of JSON.parse(localStorage.getItem(storageKey) || '[]')) {
        if (item?.scope === current && item.rollId != null && item.id) {
          jobs.set(jobKey(item.rollId), item.asString ? item.id : { id: item.id });
        }
      }
    } catch { /* ignore invalid or unavailable storage */ }
  };
  hydrate();

  const persist = () => {
    if (!storageKey) return;
    try {
      const currentScope = scope();
      const refs = [...jobs.entries()].flatMap(([key, job]) => {
        const id = typeof job === 'string' ? job : job?.id;
        if (job?.local || !id) return [];
        try {
          const parsed = JSON.parse(key);
          return parsed[0].replace(/\/+$/, '') === getApiBase().replace(/\/+$/, '') && parsed[1] === getAuthToken()
            ? [{ scope: currentScope, rollId: parsed[3], id, asString: typeof job === 'string' }]
            : [];
        } catch { return []; }
      });
      if (refs.length) localStorage.setItem(storageKey, JSON.stringify(refs));
      else localStorage.removeItem(storageKey);
    } catch { /* persistence is best effort */ }
  };
  const set = jobs.set.bind(jobs);
  const get = jobs.get.bind(jobs);
  const del = jobs.delete.bind(jobs);
  const clear = jobs.clear.bind(jobs);
  jobs.get = key => { hydrate(); return get(key); };
  jobs.set = (key, value) => { hydrate(); set(key, value); persist(); return jobs; };
  jobs.delete = key => { hydrate(); const removed = del(key); persist(); return removed; };
  jobs.clear = () => { clear(); clearPersistedJobs(); };
  registries.add(jobs);
  return jobs;
}

export function ownsJob(jobs, key, id, rollId) {
  const record = jobs.get(key);
  return key === jobKey(rollId) && (typeof record === 'string' ? record : record?.id) === id;
}

export function bindJobAction(jobs, key, id, rollId, action) {
  return async (...args) => {
    if (!ownsJob(jobs, key, id, rollId)) throw new Error('任务上下文已改变');
    const result = await action(...args);
    if (!ownsJob(jobs, key, id, rollId)) throw new Error('任务上下文已改变');
    return result;
  };
}

export function clearBackgroundJobs() {
  epoch++;
  clearPersistedJobs();
  for (const jobs of registries) {
    for (const job of jobs.values()) {
      job.controller?.abort();
      if (job.local && typeof job.local === 'object') job.local.cancelled = true;
    }
    jobs.clear();
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('fg-auth-token-changed', clearBackgroundJobs);
  window.addEventListener('fg-server-changing', clearBackgroundJobs);
}
