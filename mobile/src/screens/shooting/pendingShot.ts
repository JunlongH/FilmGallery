import { uuid } from 'expo-modules-core';

export interface PendingShot {
  _id: string;
  date: string;
  shot_time: string;
  count: number;
  iso?: number;
  lens: string;
  aperture: number | null;
  focal_length: number | null;
  shutter_speed: string;
  country: string;
  city: string;
  detail_location: string;
  latitude: number | null;
  longitude: number | null;
  caption: string;
}

export function pendingShotKey(server: string, session: string | null, roll: number | string) {
  return 'pendingShot:' + uuid.v5(JSON.stringify([server, session, String(roll)]), uuid.namespace.url);
}

export function newShotId() {
  return uuid.v4();
}

export function readRawLogs(raw: unknown): any[] {
  if (raw == null || raw === '') return [];
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!Array.isArray(parsed)) throw new Error('Invalid shot log list');
  return parsed;
}

export function hasReceipt(raw: unknown, entry: PendingShot) {
  return readRawLogs(raw).some(row => row?._id === entry._id &&
    Object.entries(entry).every(([key, value]) => row[key] === value));
}
