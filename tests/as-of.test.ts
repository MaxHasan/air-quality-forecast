import { describe, expect, it } from 'vitest';
import {
  dailyMeansAsOf,
  issueCutoff,
  weatherFinalAt,
  weatherSettledAt,
  type HourlyAqLanded,
  type WeatherRun,
} from '../scripts/experiments/as-of';
import { WEATHER_LAG_DAYS } from '@/lib/features-sg';

/**
 * as-of.ts rebuilds what the forecast run on an issue date could see. If these
 * drift, the autofit export quietly trains on values that were revised after
 * the forecast was made.
 */

const TZ = 'Asia/Singapore' as const;

/** One station-hour of PM2.5 for local day 2026-11-19 (SGT = UTC+8), landed `lagH` hours later. */
function hour(localHour: number, pm25: number, lagH = 1): HourlyAqLanded {
  const observed = Date.UTC(2026, 10, 19, localHour - 8);
  return {
    station_id: 5,
    observed_at: new Date(observed).toISOString(),
    pm25_ugm3: pm25,
    ingested_at: new Date(observed + lagH * 3_600_000).toISOString(),
  };
}

describe('dailyMeansAsOf', () => {
  const hours = [...Array.from({ length: 23 }, (_, h) => hour(h, 10)), hour(23, 58, 30)];

  it('uses only hours that had landed by the cutoff', () => {
    const before = dailyMeansAsOf(hours, TZ, new Date('2026-11-20T12:37:00Z'), '2026-11-19', '2026-11-19');
    expect(before).toEqual([{ local_date: '2026-11-19', pm25_avg: 10, hours_count: 23 }]);
  });

  it('includes the late hour once it has landed', () => {
    const after = dailyMeansAsOf(hours, TZ, new Date('2026-11-21T12:37:00Z'), '2026-11-19', '2026-11-19');
    expect(after).toEqual([{ local_date: '2026-11-19', pm25_avg: 12, hours_count: 24 }]);
  });
});

/** The production schedule: 01/07/13/19:29 UTC, past_days 2, each run taking a minute. */
function scheduledRuns(fromUtcDay: number, days: number): WeatherRun[] {
  const out: WeatherRun[] = [];
  for (let d = 0; d < days; d += 1) {
    for (const h of [1, 7, 13, 19]) {
      const startedAt = new Date(Date.UTC(2026, 10, fromUtcDay + d, h, 29));
      out.push({ startedAt, finishedAt: new Date(startedAt.getTime() + 60_000), pastDays: 2, forecastDays: 1 });
    }
  }
  return out;
}

describe('weatherSettledAt / weatherFinalAt', () => {
  const runs = scheduledRuns(10, 20);
  const cutoff = new Date('2026-11-20T12:37:00Z'); // the 20:37 SGT run on 2026-11-20

  it('a Singapore day settles with the 19:29 UTC run two days later', () => {
    expect(weatherSettledAt('2026-11-17', TZ, runs)?.toISOString()).toBe('2026-11-19T19:30:00.000Z');
  });

  it('at the evening cutoff, asOf − 3 is final and nothing fresher is', () => {
    expect(weatherFinalAt('2026-11-17', TZ, cutoff, runs)).toBe(true);
    expect(weatherFinalAt('2026-11-18', TZ, cutoff, runs)).toBe(false);
    expect(weatherFinalAt('2026-11-19', TZ, cutoff, runs)).toBe(false);
  });

  it('at an early-morning cutoff, asOf − 3 is still open (the Sep–Oct runs fired at 00:00–05:00 SGT)', () => {
    const early = new Date('2026-11-19T16:30:00Z'); // 00:30 SGT on 2026-11-20
    expect(weatherFinalAt('2026-11-17', TZ, early, runs)).toBe(false);
    expect(weatherFinalAt('2026-11-16', TZ, early, runs)).toBe(true);
  });

  it(`asOf − ${WEATHER_LAG_DAYS} is final at every hour of asOf, even with every ingest drifted to its UTC day's end`, () => {
    const drifted = runs.map((r) => ({
      ...r,
      startedAt: new Date(r.startedAt.getTime() + 4.5 * 3_600_000 - 60_000),
      finishedAt: new Date(r.startedAt.getTime() + 4.5 * 3_600_000 - 1_000),
    }));
    for (let h = 0; h < 24; h += 1) {
      const at = new Date(Date.UTC(2026, 10, 19, 16 + h)); // 2026-11-20, h:00 SGT
      expect(weatherFinalAt('2026-11-16', TZ, at, drifted)).toBe(true);
    }
  });

  it('a wide backfill after the cutoff unsettles every day it re-fetched', () => {
    const backfill: WeatherRun = {
      startedAt: new Date('2026-11-25T03:00:00Z'),
      finishedAt: new Date('2026-11-25T03:02:00Z'),
      pastDays: 92,
      forecastDays: 1,
    };
    expect(weatherFinalAt('2026-11-10', TZ, cutoff, [...runs, backfill])).toBe(false);
  });

  it('a day no run fetched by the cutoff did not exist yet', () => {
    expect(weatherSettledAt('2026-12-25', TZ, runs)).toBeNull();
    expect(weatherFinalAt('2026-12-25', TZ, cutoff, runs)).toBe(false);
  });
});

describe('issueCutoff', () => {
  it('uses run_at when it falls on the issue date', () => {
    expect(issueCutoff('2026-11-20T12:40:11Z', '2026-11-20', TZ)).toEqual({
      cutoff: new Date('2026-11-20T12:40:11Z'),
      source: 'run_at',
    });
  });

  it('a drifted run_at still counts when its LOCAL date is the issue date', () => {
    // 22:33 UTC on the 19th is 06:33 SGT on the 20th.
    expect(issueCutoff('2026-11-19T22:33:08Z', '2026-11-20', TZ).source).toBe('run_at');
  });

  it('falls back to 20:37 SGT on the issue date', () => {
    expect(issueCutoff(null, '2026-11-20', TZ)).toEqual({ cutoff: new Date('2026-11-20T12:37:00Z'), source: 'scheduled' });
    expect(issueCutoff('2026-11-22T12:37:00Z', '2026-11-20', TZ).source).toBe('scheduled');
  });
});
