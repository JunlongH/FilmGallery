import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { uuid } from 'expo-modules-core';
import { getAuthRevision, getAuthToken, subscribeAuthChanges } from '../../api/client';
import { getFilmItems, getFilms } from '../../api/filmItems';
import { ApiContext } from '../../context/ApiContext';
import { useT } from '../../i18n';
import type { Film, FilmItem } from '../../types';

const PAGE_SIZE = 50;

export function useLoadedRollScope() {
  const { baseUrl } = useContext(ApiContext);
  const revision = useSyncExternalStore(subscribeAuthChanges, getAuthRevision);
  return useMemo(() => {
    const token = getAuthToken();
    const storageKey = token
      ? 'lastLoadedRoll:' + uuid.v5(JSON.stringify([baseUrl, token]), uuid.namespace.url)
      : `lastLoadedRoll@${baseUrl}`;
    return { baseUrl, storageKey, revision };
  }, [baseUrl, revision]);
}

export function useLoadedRolls(scope: ReturnType<typeof useLoadedRollScope>) {
  const t = useT();
  const [items, setItems] = useState<FilmItem[] | null>(null);
  const [films, setFilms] = useState<Film[]>([]);
  const [lastId, setLastId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const request = useRef(0);
  const selection = useRef(0);
  useEffect(() => () => { request.current++; }, []);

  const refresh = useCallback(() => {
    const generation = ++request.current;
    const current = () => generation === request.current && scope.revision === getAuthRevision();
    const choice = selection.current;
    setLoading(true);
    setFailed(false);
    AsyncStorage.getItem(scope.storageKey).then(id => {
      if (current() && choice === selection.current) setLastId(id);
    }).catch(() => {});

    async function load() {
      if (!scope.baseUrl) throw new Error('Missing gallery server');
      const found = new Map<string, FilmItem>();
      for (let offset = 0; ; offset += PAGE_SIZE) {
        const response = await getFilmItems({ status: 'loaded', limit: PAGE_SIZE, ...(offset ? { offset } : {}) });
        if (!current()) return;
        const page = Array.isArray(response) ? response : response?.items;
        if (!Array.isArray(page)) throw new Error('Invalid film items response');
        const previousSize = found.size;
        for (const roll of page) {
          if (roll.id != null && (!roll.status || roll.status === 'loaded')) found.set(String(roll.id), roll);
        }
        if (page.length < PAGE_SIZE || found.size === previousSize) break;
      }
      const loaded = Array.from(found.values());
      setItems(loaded);
      setLoading(false);
      if (loaded.some(roll => roll.film_id && (!roll.film_name || !roll.iso))) {
        getFilms().then(result => { if (current()) setFilms(result); }).catch(() => {});
      }
    }
    load().catch(() => {
      if (current()) { setFailed(true); setLoading(false); }
    });
  }, [scope]);

  const choose = useCallback((roll: FilmItem) => {
    selection.current++;
    const id = String(roll.id);
    setLastId(id);
    void AsyncStorage.setItem(scope.storageKey, id).catch(() => {});
  }, [scope]);
  const catalog = useMemo(() => new Map(films.map(film => [String(film.id), film])), [films]);
  const nameOf = useCallback((roll: FilmItem): string => roll.film_name || catalog.get(String(roll.film_id))?.name
    || roll.film_type || t('home.rollFallback', { id: String(roll.id) }), [catalog, t]);
  const isoOf = (roll: FilmItem) => Number(roll.iso || catalog.get(String(roll.film_id))?.iso) || null;
  const selected = items?.find(item => String(item.id) === lastId) ?? items?.[0];
  return { items, selected, lastId, choose, nameOf, isoOf, refresh, failed, loading };
}
