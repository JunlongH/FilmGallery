type Fetcher<T> = () => Promise<T>;
type Listener = () => void;

interface Entry<T> {
  data?: T;
  error?: string;
  updatedAt: number;
  promise?: Promise<T>;
  pendingUpdates?: Array<(data: T) => T>;
}

const DEFAULT_TTL = 60_000;

const store = new Map<string, Entry<any>>();
const listeners = new Map<string, Set<Listener>>();
const generations = new Map<string, number>();
export function getQueryGeneration(key: string): number { return generations.get(key) ?? 0; }
function advance(key: string): void { generations.set(key, getQueryGeneration(key) + 1); }

function emit(key: string): void {
  listeners.get(key)?.forEach((cb) => cb());
}

export function getQueryData<T>(key: string): T | undefined {
  return store.get(key)?.data as T | undefined;
}

export function getQueryError(key: string): string | undefined {
  return store.get(key)?.error;
}

export function hasQueryData(key: string): boolean {
  return store.get(key)?.data !== undefined;
}

export function subscribeQuery(key: string, cb: Listener): () => void {
  let set = listeners.get(key);
  if (!set) {
    set = new Set();
    listeners.set(key, set);
  }
  set.add(cb);
  return () => {
    set!.delete(cb);
    if (set!.size === 0) listeners.delete(key);
  };
}

function setEntry<T>(key: string, patch: Partial<Entry<T>>): void {
  const prev = store.get(key) ?? { updatedAt: 0 };
  store.set(key, { ...prev, ...patch } as Entry<T>);
  emit(key);
}

export function invalidateQueries(match?: string | ((key: string) => boolean)): void {
  if (!match) {
    for (const key of store.keys()) advance(key);
    store.clear();
    listeners.forEach((set) => set.forEach((cb) => cb()));
    return;
  }
  const matches = typeof match === 'string' ? (key: string) => key.startsWith(match) : match;
  for (const key of [...store.keys()]) {
    if (matches(key)) {
      advance(key);
      store.delete(key);
      emit(key);
    }
  }
}

export function setQueryData<T>(key: string, data: T): void {
  advance(key);
  setEntry(key, { data, error: undefined, updatedAt: Date.now(), promise: undefined, pendingUpdates: undefined });
}

export function updateMatchingQueries<T>(match: string | ((key: string) => boolean), update: (data: T) => T): void {
  const matches = typeof match === 'string' ? (key: string) => key.startsWith(match) : match;
  for (const [key, entry] of store) {
    if (!matches(key)) continue;
    if (entry.promise) (entry.pendingUpdates ??= []).push(update);
    if (entry.data !== undefined) {
      const next = update(entry.data);
      if (next !== entry.data) setEntry(key, { data: next });
    }
  }
}

export function removeQueryData(key: string): void {
  advance(key);
  store.delete(key);
  emit(key);
}

export async function fetchQuery<T>(
  key: string,
  fetcher: Fetcher<T>,
  ttl: number = DEFAULT_TTL,
): Promise<T> {
  const existing = store.get(key) as Entry<T> | undefined;
  if (existing?.data !== undefined && Date.now() - existing.updatedAt < ttl) {
    return existing.data;
  }
  if (existing?.promise) {
    return existing.promise;
  }
  const generation = getQueryGeneration(key);
  const promise = fetcher()
    .then((data) => {
      if (getQueryGeneration(key) !== generation) return data;
      const updates = store.get(key)?.pendingUpdates;
      const result = updates ? updates.reduce((value, update) => update(value), data) : data;
      setEntry(key, { data: result, error: undefined, updatedAt: Date.now(), promise: undefined, pendingUpdates: undefined });
      return result;
    })
    .catch((err) => {
      if (getQueryGeneration(key) === generation) setEntry(key, {
        error: err instanceof Error ? err.message : String(err),
        promise: undefined,
        pendingUpdates: undefined,
      });
      throw err;
    });
  setEntry(key, { promise });
  return promise;
}
