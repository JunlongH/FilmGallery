import { api } from '../../api/client';
import type { LibraryMode } from '../../hooks/useLibraryMode';

export interface MonthlyCount { month: string; count: number }
export interface RankedCount { name: string; count: number }
interface Costs {
  summary?: { total_purchase: number; total_develop: number; roll_count: number };
  byCurrency?: { currency: string; purchase: number; develop: number }[];
}
interface StatsData {
  overview: { total_photos?: number; total_rolls?: number; total_digital_photos?: number; total_cost?: number };
  activity: MonthlyCount[];
  gear: { cameras?: RankedCount[]; lenses?: RankedCount[]; films?: RankedCount[] };
  albumCount?: number;
  inventory?: { value?: { total_count?: number; total_value?: number } };
  costs?: Costs;
}

export async function fetchLibraryStats(mode: LibraryMode): Promise<StatsData> {
  const summary = api.http.get('/api/stats/summary', { mode });
  const equipment = api.http.get('/api/stats/gear', { mode });
  if (mode === 'digital') {
    const [overview, gear, activity, albums] = await Promise.all([
      summary, equipment, api.http.get('/api/stats/digital/monthly'),
      api.http.get('/api/albums', { include_deleted: false }),
    ]);
    return { overview, gear, activity, albumCount: Array.isArray(albums) ? albums.length : undefined };
  }
  const [overview, gear, activity, inventory, costs] = await Promise.all([
    summary, equipment, api.http.get('/api/stats/activity', { mode }),
    api.http.get('/api/stats/inventory', { mode }), api.http.get('/api/stats/costs', { mode }),
  ]);
  return { overview, gear, activity, costs, inventory };
}

export function lastSixMonths(activity: MonthlyCount[], today = new Date()): MonthlyCount[] {
  const counts = new Map(activity.map(row => [row.month, row.count]));
  return Array.from({ length: 6 }, (_, i) => {
    const date = new Date(today.getFullYear(), today.getMonth() - 5 + i, 1);
    const month = date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0');
    return { month, count: counts.get(month) ?? 0 };
  });
}
