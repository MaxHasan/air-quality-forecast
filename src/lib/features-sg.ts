/**
 * features-sg.ts — ONE definition of the tabular feature row for a 1-day-ahead
 * PM2.5 forecast issued on `asOf` for `asOf + 1`.
 *
 * Written for the autofit (TabPFN) A/B on the five Singapore regions, and
 * shared on purpose: if that experiment ever graduates to production, the
 * nightly job must build its inputs with this exact function, for the reason
 * rolling.ts gives at length — the train/inference mismatch this project has
 * already paid for twice came from two copies of one definition drifting apart.
 *
 * Information parity with the 20:37 local run on `asOf`:
 *   - PM2.5: complete days strictly before `asOf` only (the same rule as
 *     `selectAnchors`; today's partial row is never an input).
 *   - Weather: the last COMPLETE day, `asOf − 1`. Neither `asOf` itself (still
 *     partial at 20:37) nor the target day (an oracle) is ever read.
 *   - CAMS: the h1 forecast for the target day, which the run already has.
 *
 * Pure: no I/O, no clock. `asOf` is always passed in.
 */

import { addLocalDays } from './format';
import { selectAnchors, lagSpec, type DailyMean } from './rolling';
import { MIN_HOURS_FOR_SCORING, ROLLING_MEAN_WINDOW_DAYS } from './stations';
import type { LocalDate } from './types';

/** How many individual prior days are exposed as `pm25_d1..pm25_dN`. */
export const FEATURE_LAG_DAYS = 7;

/** The `daily_weather` columns this module reads, and no others. */
export interface DailyWeatherRow {
  local_date: LocalDate;
  temp_avg_c: number | null;
  wind_speed_avg_ms: number | null;
  wind_speed_max_ms: number | null;
  wind_dir_vector_deg: number | null;
  wind_dir_consistency: number | null;
  rh_avg_pct: number | null;
  precip_mm_total: number | null;
  blh_avg_m: number | null;
  hours_count: number;
}

/** A weather day needs this many hours to count as complete. Mirrors the 20-of-24 bar the calibration used for ERA5. */
export const MIN_WEATHER_HOURS = 20;

export interface SgFeatureRow {
  /** Complete daily means for asOf−1 … asOf−7; null where that day is missing or under 12 hours. */
  pm25_d1: number | null;
  pm25_d2: number | null;
  pm25_d3: number | null;
  pm25_d4: number | null;
  pm25_d5: number | null;
  pm25_d6: number | null;
  pm25_d7: number | null;
  /** Exactly production's `rolling_mean` value for this issue date. */
  pm25_roll7: number | null;
  /** Exactly production's `persistence` value for this issue date. */
  pm25_persist: number | null;
  /** Weather of asOf − 1. */
  wx_wind_avg_ms: number | null;
  wx_wind_max_ms: number | null;
  wx_wind_dir_deg: number | null;
  wx_wind_dir_consistency: number | null;
  wx_temp_avg_c: number | null;
  wx_rh_avg_pct: number | null;
  wx_precip_mm: number | null;
  wx_blh_avg_m: number | null;
  /** CAMS forecast for asOf + 1, as the run on asOf computed it. */
  cams_h1: number | null;
}

/** Every column name, in a stable order — the CSV header and the parity test both use it. */
export const SG_FEATURE_COLUMNS: readonly (keyof SgFeatureRow)[] = [
  'pm25_d1',
  'pm25_d2',
  'pm25_d3',
  'pm25_d4',
  'pm25_d5',
  'pm25_d6',
  'pm25_d7',
  'pm25_roll7',
  'pm25_persist',
  'wx_wind_avg_ms',
  'wx_wind_max_ms',
  'wx_wind_dir_deg',
  'wx_wind_dir_consistency',
  'wx_temp_avg_c',
  'wx_rh_avg_pct',
  'wx_precip_mm',
  'wx_blh_avg_m',
  'cams_h1',
] as const;

export interface SgFeatureResult {
  features: SgFeatureRow;
  /** The newest date any input was read from. Always < asOf for PM2.5 and weather — asserted by callers. */
  newestInputDate: LocalDate | null;
}

const num = (x: number | null | undefined): number | null =>
  typeof x === 'number' && Number.isFinite(x) ? x : null;

/**
 * The feature row for a forecast issued on `asOf`.
 *
 * `dailyMeans` and `weatherRows` may hold any dates, in any order, including
 * dates on or after `asOf`: everything at or past the information cut-off is
 * ignored here rather than trusted to the caller.
 */
export function buildSgFeatures(
  dailyMeans: readonly DailyMean[],
  weatherRows: readonly DailyWeatherRow[],
  camsH1: number | null,
  asOf: LocalDate,
): SgFeatureResult {
  const sel = selectAnchors(dailyMeans, asOf, lagSpec(ROLLING_MEAN_WINDOW_DAYS, MIN_HOURS_FOR_SCORING));

  // Deepest row per date, as selectAnchors resolves duplicates.
  const byDate = new Map<LocalDate, DailyMean>();
  for (const r of dailyMeans) {
    const seen = byDate.get(r.local_date);
    if (!seen || r.hours_count > seen.hours_count) byDate.set(r.local_date, r);
  }

  const lags: (number | null)[] = [];
  let newest: LocalDate | null = null;
  for (let k = 1; k <= FEATURE_LAG_DAYS; k += 1) {
    const d = addLocalDays(asOf, -k);
    const row = d ? byDate.get(d) : undefined;
    const ok = row && row.hours_count >= MIN_HOURS_FOR_SCORING && Number.isFinite(row.pm25_avg);
    lags.push(ok ? row.pm25_avg : null);
    if (ok && d && (newest === null || d > newest)) newest = d;
  }

  const wxDate = addLocalDays(asOf, -1);
  const wx = wxDate
    ? weatherRows.find((w) => w.local_date === wxDate && w.hours_count >= MIN_WEATHER_HOURS)
    : undefined;
  if (wx && (newest === null || wx.local_date > newest)) newest = wx.local_date;

  return {
    features: {
      pm25_d1: lags[0],
      pm25_d2: lags[1],
      pm25_d3: lags[2],
      pm25_d4: lags[3],
      pm25_d5: lags[4],
      pm25_d6: lags[5],
      pm25_d7: lags[6],
      pm25_roll7: sel.rolling?.value ?? null,
      pm25_persist: sel.anchor?.pm25_avg ?? null,
      wx_wind_avg_ms: num(wx?.wind_speed_avg_ms),
      wx_wind_max_ms: num(wx?.wind_speed_max_ms),
      wx_wind_dir_deg: num(wx?.wind_dir_vector_deg),
      wx_wind_dir_consistency: num(wx?.wind_dir_consistency),
      wx_temp_avg_c: num(wx?.temp_avg_c),
      wx_rh_avg_pct: num(wx?.rh_avg_pct),
      wx_precip_mm: num(wx?.precip_mm_total),
      wx_blh_avg_m: num(wx?.blh_avg_m),
      cams_h1: num(camsH1),
    },
    newestInputDate: newest,
  };
}
