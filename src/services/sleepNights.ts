import type { OwnerRef } from '../lib/owner.js';
import { getBlob, upsertBlob } from './dataBlob.js';
import { addCivilDays } from '../utils/civilDate.js';
import {
  type SleepNight,
  nightDateToday,
  parseSleepNights,
} from '../types/sleepNight.js';

const DOMAIN = 'sleep_nights';

export async function loadSleepNights(owner: OwnerRef): Promise<{ nights: SleepNight[]; version: number }> {
  const blob = await getBlob(owner, DOMAIN);
  if (!blob) return { nights: [], version: 0 };
  return { nights: parseSleepNights(blob.data), version: blob.version };
}

export async function saveSleepNights(
  owner: OwnerRef,
  nights: SleepNight[],
  expectedVersion: number,
): Promise<{ ok: true; version: number } | { ok: false; conflict: boolean }> {
  const sorted = [...nights].sort((a, b) => a.nightDate.localeCompare(b.nightDate));
  const result = await upsertBlob(owner, DOMAIN, expectedVersion, sorted);
  if (!result.ok) return { ok: false, conflict: true };
  return { ok: true, version: result.row.version };
}

export function getLastNight(nights: SleepNight[]): SleepNight | null {
  const today = nightDateToday();
  return nights.reduce<SleepNight | null>((latest, night) =>
    night.nightDate <= today && (night.durationMinutes > 0 || night.checkInAt) &&
    (!latest || night.nightDate > latest.nightDate) ? night : latest, null);
}

export function hasMorningCheckInToday(nights: SleepNight[]): boolean {
  const today = nightDateToday();
  const night = nights.find((n) => n.nightDate === today);
  return Boolean(night?.checkInAt);
}

export interface MorningCheckInInput {
  subjectiveMood: 1 | 2 | 3 | 4;
  bedtimeBucket?: 'before_23' | '23_01' | 'after_01';
  morningTags?: string[];
}

export async function applyMorningCheckIn(
  owner: OwnerRef,
  input: MorningCheckInInput,
): Promise<{ night: SleepNight; version: number }> {
  const today = nightDateToday();
  const now = new Date().toISOString();
  const emptyNight: SleepNight = {
    id: `night_${Date.now()}`,
    nightDate: today,
    score: 0,
    durationMinutes: 0,
    deepMinutes: 0,
    lightMinutes: 0,
    remMinutes: 0,
    awakeMinutes: 0,
    primarySource: 'user_self_report',
    confidence: 'medium',
    synthesizedAt: now,
    version: 1,
  };

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const { nights, version } = await loadSleepNights(owner);
    const idx = nights.findIndex((n) => n.nightDate === today);
    const base = nights[idx] ?? emptyNight;
    const updated: SleepNight = {
      ...base,
      subjectiveMood: input.subjectiveMood,
      bedtimeBucket: input.bedtimeBucket ?? base.bedtimeBucket,
      morningTags: input.morningTags ?? base.morningTags ?? [],
      checkInAt: now,
      version: (base.version ?? 0) + 1,
    };
    if (idx >= 0) nights[idx] = updated;
    else nights.push(updated);
    const saved = await saveSleepNights(owner, nights, version);
    if (saved.ok) return { night: updated, version: saved.version };
  }
  throw new SleepNightsConflictError();
}

export class SleepNightsConflictError extends Error {
  constructor() { super('sleep_nights_conflict'); }
}

const WEEKDAY = ['日', '一', '二', '三', '四', '五', '六'];

export interface WeekTimelineDay {
  nightDate: string;
  label: string;
  weekday: string;
  hasData: boolean;
  score?: number;
  durationHours?: number;
  checkedIn?: boolean;
}

export function buildRollingWeekTimeline(nights: SleepNight[]): WeekTimelineDay[] {
  const byDate = new Map(nights.map((n) => [n.nightDate, n]));
  const slots: WeekTimelineDay[] = [];
  const today = nightDateToday();

  for (let offset = 6; offset >= 0; offset -= 1) {
    const nightDate = addCivilDays(today, -offset);
    const weekday = new Date(`${nightDate}T00:00:00Z`).getUTCDay();
    const rec = byDate.get(nightDate);
    slots.push({
      nightDate,
      label: nightDate.slice(5),
      weekday: WEEKDAY[weekday]!,
      hasData: Boolean(rec && (rec.durationMinutes > 0 || rec.checkInAt)),
      score: rec && rec.primarySource !== 'user_self_report' && rec.durationMinutes > 0 && rec.score > 0 ? rec.score : undefined,
      durationHours: rec?.durationMinutes ? +(rec.durationMinutes / 60).toFixed(1) : undefined,
      checkedIn: Boolean(rec?.checkInAt),
    });
  }
  return slots;
}
