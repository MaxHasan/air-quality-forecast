import { describe, expect, it } from 'vitest';
import {
  assertNoLookahead,
  buildSgFeatures,
  SG_FEATURE_COLUMNS,
  WEATHER_LAG_DAYS,
  type DailyWeatherRow,
} from '@/lib/features-sg';
import { lagSpec, selectAnchors, type DailyMean } from '@/lib/rolling';
import { MIN_HOURS_FOR_SCORING, ROLLING_MEAN_WINDOW_DAYS } from '@/lib/stations';
import { addLocalDays } from '@/lib/format';

/**
 * features-sg.ts is the row the autofit A/B trained B on, and the row a
 * production job would have to rebuild. These tests pin the two promises that
 * make the A/B honest: nothing from the issue date or later is ever an input,
 * and the lag features are production's own values, not a lookalike.
 */

const ASOF = '2026-11-20';
const TARGET = addLocalDays(ASOF, 1) as string;
const back = (n: number): string => addLocalDays(ASOF, -n) as string;

function day(local_date: string, pm25_avg: number, hours_count = 24): DailyMean {
  return { local_date, pm25_avg, hours_count };
}

function wxDay(local_date: string, wind: number, hours_count = 24): DailyWeatherRow {
  return {
    local_date,
    temp_avg_c: 28,
    wind_speed_avg_ms: wind,
    wind_speed_max_ms: wind + 2,
    wind_dir_vector_deg: 180,
    wind_dir_consistency: 0.8,
    rh_avg_pct: 80,
    precip_mm_total: 1,
    blh_avg_m: 600,
    hours_count,
  };
}

/** Ten complete days before ASOF, values 10, 11, … counting back. */
const HISTORY: DailyMean[] = Array.from({ length: 10 }, (_, i) => day(back(i + 1), 10 + i));
const WEATHER: DailyWeatherRow[] = [1, 2, 3, 4].map((k) => wxDay(back(k), k));

describe('buildSgFeatures — the lags are production’s', () => {
  it('pm25_roll7 and pm25_persist equal selectAnchors on the same rows', () => {
    const sel = selectAnchors(HISTORY, ASOF, lagSpec(ROLLING_MEAN_WINDOW_DAYS, MIN_HOURS_FOR_SCORING));
    const { features } = buildSgFeatures(HISTORY, WEATHER, 12.5, ASOF);
    expect(features.pm25_roll7).toBe(sel.rolling?.value);
    expect(features.pm25_persist).toBe(sel.anchor?.pm25_avg);
    expect(features.pm25_d1).toBe(10);
    expect(features.pm25_d7).toBe(16);
    expect(features.cams_h1).toBe(12.5);
  });

  it('a short day is a missing lag, not a value', () => {
    const rows = [...HISTORY.filter((r) => r.local_date !== back(2)), day(back(2), 99, MIN_HOURS_FOR_SCORING - 1)];
    const { features, inputDates } = buildSgFeatures(rows, WEATHER, null, ASOF);
    expect(features.pm25_d2).toBeNull();
    expect(inputDates.lagDates).not.toContain(back(2));
  });

  it('a non-finite duplicate cannot shadow the real row (selectAnchors’ rule)', () => {
    const rows = [...HISTORY, day(back(1), Number.NaN, 24)].map((r) =>
      r.local_date === back(1) && Number.isFinite(r.pm25_avg) ? { ...r, hours_count: 20 } : r,
    );
    const { features } = buildSgFeatures(rows, WEATHER, null, ASOF);
    const sel = selectAnchors(rows, ASOF, lagSpec(ROLLING_MEAN_WINDOW_DAYS, MIN_HOURS_FOR_SCORING));
    expect(features.pm25_d1).toBe(10);
    expect(features.pm25_d1).toBe(sel.anchor?.pm25_avg);
  });

  it('emits exactly the declared columns, in order', () => {
    const { features } = buildSgFeatures(HISTORY, WEATHER, null, ASOF);
    expect(Object.keys(features)).toEqual([...SG_FEATURE_COLUMNS]);
  });
});

describe('buildSgFeatures — nothing from the issue date or later', () => {
  it('ignores today, the target day and anything after', () => {
    const poisoned = [...HISTORY, day(ASOF, 500, 19), day(TARGET, 600), day(addLocalDays(TARGET, 3) as string, 700)];
    const wxPoisoned = [...WEATHER, wxDay(ASOF, 50), wxDay(TARGET, 60)];
    expect(buildSgFeatures(poisoned, wxPoisoned, null, ASOF)).toEqual(buildSgFeatures(HISTORY, WEATHER, null, ASOF));
  });

  it(`takes weather from asOf − ${WEATHER_LAG_DAYS} only — fresher days are still being rewritten`, () => {
    const { features, inputDates } = buildSgFeatures(HISTORY, WEATHER, null, ASOF);
    expect(features.wx_wind_avg_ms).toBe(WEATHER_LAG_DAYS);
    expect(inputDates.weatherDate).toBe(back(WEATHER_LAG_DAYS));
  });

  it('a weather day under 20 hours is missing, and no other day stands in', () => {
    const wx = WEATHER.map((w) => (w.local_date === back(WEATHER_LAG_DAYS) ? { ...w, hours_count: 19 } : w));
    const { features, inputDates } = buildSgFeatures(HISTORY, wx, null, ASOF);
    expect(features.wx_wind_avg_ms).toBeNull();
    expect(inputDates.weatherDate).toBeNull();
  });
});

describe('assertNoLookahead', () => {
  it('passes a row built for the right issue date', () => {
    expect(() => assertNoLookahead(buildSgFeatures(HISTORY, WEATHER, null, ASOF), TARGET)).not.toThrow();
  });

  it('catches a caller that passed the target as asOf (the bug the old guard could not see)', () => {
    const history = [...HISTORY, day(ASOF, 40)];
    const leaked = buildSgFeatures(history, WEATHER, null, TARGET);
    expect(() => assertNoLookahead(leaked, TARGET)).toThrow(/LEAK: .* PM2\.5 from 2026-11-20/);
  });

  it('catches weather fresher than the settled day', () => {
    const r = buildSgFeatures(HISTORY, WEATHER, null, ASOF);
    const fresh = { ...r, inputDates: { ...r.inputDates, weatherDate: back(1) } };
    expect(() => assertNoLookahead(fresh, TARGET)).toThrow(/LEAK: .* weather/);
  });

  it('catches a rolling window that reaches the issue date', () => {
    const r = buildSgFeatures(HISTORY, WEATHER, null, ASOF);
    const bad = { ...r, inputDates: { ...r.inputDates, rollingWindow: { start: back(6), end: ASOF } } };
    expect(() => assertNoLookahead(bad, TARGET)).toThrow(/LEAK/);
  });
});
