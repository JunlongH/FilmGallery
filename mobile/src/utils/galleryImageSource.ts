import { uuid } from 'expo-modules-core';

function sharesOrigin(uri: string, base?: string) {
  if (!base) return false;
  try {
    const url = new URL(uri);
    return (url.protocol === 'http:' || url.protocol === 'https:') && new URL(base).origin === url.origin;
  } catch {
    return false;
  }
}

let lastRevision = -1;
let cacheScope = '';

/** Preserve disk hits for the same account across launches. Public images
 * retain Expo's existing URI key. Only configured gallery origins get a token. */
export function galleryImageSource(uri: string, base: string, backup: string | undefined,
  token: string | null, revision: number) {
  if (!token || !(sharesOrigin(uri, base) || sharesOrigin(uri, backup))) return { uri };
  if (lastRevision !== revision) {
    // Expo's name-based UUID hashes the bearer token before it reaches any
    // native cache key. The fallback is scoped to this runtime on older hosts.
    try {
      cacheScope = uuid.v5(token, '518ebb20-4af5-4c2a-b940-dd24b89a970b');
    } catch {
      cacheScope = Date.now().toString(36) + Math.random().toString(36).slice(2);
    }
    lastRevision = revision;
  }
  return { uri, headers: { Authorization: 'Bearer ' + token }, cacheKey: cacheScope + '|' + uri };
}
