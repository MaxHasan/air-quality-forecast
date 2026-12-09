/**
 * as-of.ts — rebuild what a forecast run could actually see at its cutoff.
 *
 * `daily_aq` and `daily_weather` are rewritten after the fact: rollups re-run
 * over trailing days as late hours land, and `ingest-weather` rewrites the last
 * two UTC days of Open-Meteo hours on every run. A training row read from
 * today's tables therefore carries values the run on its issue date never had.
 * These helpers are the fix, and they are pure so tests can pin them.
 *
 *   PM2.5    `aq_observations.ingested_at` is the time an hour FIRST landed:
 *            it defaults to now() on insert and no ingest writes it, so an
 *            upsert never moves it. Re-aggregating only the hours that had
 *            landed by the cutoff reproduces the daily means that run's rollup
 *            produced. (An hour whose VALUE was revised in place cannot be
 *            rebuilt; the exporter's self-check against stored predictions is
 *            what measures that residual.)
 *   weather  Hourly rows are overwritten in place, so values at a cutoff cannot
 *            be rebuilt. A day is admitted only once the last ingest that could
 *            rewrite it has finished (`weatherSettledAt`).
 */

import { aggregateDailyAq, groupByLocalDate, type HourlyAq } from '../lib/aggregate';
import { addLocalDays, localDayUtcRange, toLocalDate } from '../../src/lib/format';
import type { DailyMean } from '../../src/lib/rolling';
import type { IsoTimestamp, LocalDate, TimeZone } from '../../src/lib/types';

export interface HourlyAqLanded extends HourlyAq {
  ingested_at: IsoTimestamp;
}

/**
 * Daily means for every local date in [fromDate, toDate], from only the hours
 * that had landed by `cutoff` — the same aggregation the rollup uses.
 */
export function dailyMeansAsOf(
  hourly: readonly HourlyAqLanded[],
  tz: TimeZone,
  cutoff: Date,
  fromDate: LocalDate,
  toDate: LocalDate,
): DailyMean[] {
  const landed = hourly.filter((h) => Date.parse(h.ingested_at) <= cutoff.getTime());
  const byDate = groupByLocalDate(landed, tz);
  const out: DailyMean[] = [];
  for (let d: LocalDate | null = fromDate; d !== null && d <= toDate; d = addLocalDays(d, 1)) {
    const rows = byDate.get(d);
    if (!rows || rows.length === 0) continue;
    const agg = aggregateDailyAq(rows);
    if (agg) out.push({ local_date: d, pm25_avg: agg.pm25_avg, hours_count: agg.hours_count });
  }
  return out;
}

/** One `ingest-weather` run, from `ingestion_runs`. */
export interface WeatherRun {
  startedAt: Date;
  /** When its writes were done; `started_at` if the run never closed its row. */
  finishedAt: Date;
  /** `meta.past_days`; the workflow default is 2. */
  pastDays: number;
  /** Open-Meteo `forecast_days`; scripts/ingest/weather.ts uses 1 and does not log it. */
  forecastDays: number;
}

/**
 * When `localDate`'s weather hours stopped changing: the finish of the last
 * ingest run that fetched any of them. Null if no run ever did.
 *
 * Open-Meteo is called with `timezone=UTC`, so a run on UTC date U with
 * `past_days = P` and `forecast_days = F` writes the hours in
 * [U − P, U + F) — and rewrites any of them already stored. Every run is
 * counted, failed ones included: a run that failed halfway may still have
 * written, and counting it can only make a day settle later.
 */
export function weatherSettledAt(localDate: LocalDate, tz: TimeZone, runs: readonly WeatherRun[]): Date | null {
  const day = localDayUtcRange(localDate, tz);
  if (!day) return null;
  let settled: Date | null = null;
  for (const run of runs) {
    const y = run.startedAt.getUTCFullYear();
    const m = run.startedAt.getUTCMonth();
    const d = run.startedAt.getUTCDate();
    const from = Date.UTC(y, m, d - run.pastDays);
    const to = Date.UTC(y, m, d + run.forecastDays);
    const touches = from < day.end.getTime() && to > day.start.getTime();
    if (touches && (settled === null || run.finishedAt > settled)) settled = run.finishedAt;
  }
  return settled;
}

/** True when the weather for `localDate` existed by `cutoff` and nothing rewrote it afterwards. */
export function weatherFinalAt(localDate: LocalDate, tz: TimeZone, cutoff: Date, runs: readonly WeatherRun[]): boolean {
  const settled = weatherSettledAt(localDate, tz, runs);
  return settled !== null && settled.getTime() <= cutoff.getTime();
}

/** The scheduled predict run, local time: predict-score.yml's 12:37 UTC is 20:37 SGT. */
const SCHEDULED_LOCAL = { hour: 20, minute: 37 };

/**
 * When the forecast issued on `asOf` was cut off.
 *
 * The stored prediction's `run_at` when there is one: the scheduled run drifted
 * between 00:18 and 23:45 UTC before the external pinger, and the cutoff is
 * when the run actually read the tables. `run_at` defaults to now() on insert
 * and the upsert never rewrites it, so after a same-day re-run it is the FIRST
 * run's time — an earlier cutoff, which can only withhold information. A
 * `run_at` on another local date is not this issue's run and is ignored, in
 * favour of the scheduled time on `asOf`.
 */
export function issueCutoff(
  runAt: IsoTimestamp | null,
  asOf: LocalDate,
  tz: TimeZone,
): { cutoff: Date; source: 'run_at' | 'scheduled' } {
  if (runAt !== null && toLocalDate(runAt, tz) === asOf) return { cutoff: new Date(runAt), source: 'run_at' };
  const day = localDayUtcRange(asOf, tz);
  if (!day) throw new Error(`issueCutoff: bad date ${asOf}`);
  return {
    cutoff: new Date(day.start.getTime() + (SCHEDULED_LOCAL.hour * 60 + SCHEDULED_LOCAL.minute) * 60_000),
    source: 'scheduled',
  };
}
