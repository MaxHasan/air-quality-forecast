/**
 * export-autofit-sg.ts — the dataset for the autofit (TabPFN) A/B, Singapore only.
 *
 *   npx tsx --env-file=.env.local scripts/experiments/export-autofit-sg.ts
 *
 * Read-only against Supabase. Writes, under experiments/autofit-sg/:
 *   work/train.csv               train + validation rows, `fold` = -1 / 0. The
 *                                ONLY folder the autofit loop can see.
 *   holdout/test_features.csv    the last 20% of dates, features only — no label.
 *                                Mounted read-only for `autofit predict`.
 *   answers/baselines.csv        per test row: actual, A (rolling_mean), persistence,
 *                                CAMS. NEVER mounted into any container.
 *   manifest.json                split dates, row counts, self-check results.
 *
 * A/B design (fixed before the first export): A = rolling_mean, B = autofit.
 * Same test rows, same target (daily mean on >=12h days), horizon 1, MAE.
 *
 * Every feature is what the forecast run on asOf = target − 1 could see at its
 * cutoff (scripts/experiments/as-of.ts), not what the tables say today:
 *   - PM2.5 daily means rebuilt from only the hours that had landed by then;
 *   - weather of asOf − 4 (WEATHER_LAG_DAYS), the newest day that is final
 *     whenever the run fires, and admitted only if the ingest log agrees;
 *   - the CAMS h1 forecast that run stored.
 * The label is today's final daily mean, as scoring uses.
 *
 * Why Singapore only: data.gov.sg's licence permits storage and redisplay, and
 * autofit uploads every row to Prior Labs' API. Nafas (do-not-redistribute) and
 * WAQI-derived history stay home.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { serviceClient, selectAllPages, loadLocations, loadStations } from '../lib/db';
import { addLocalDays, todayLocalDate } from '../../src/lib/format';
import {
  assertNoLookahead,
  buildSgFeatures,
  SG_FEATURE_COLUMNS,
  WEATHER_LAG_DAYS,
  type DailyWeatherRow,
  type SgFeatureRow,
} from '../../src/lib/features-sg';
import { MIN_HOURS_FOR_SCORING } from '../../src/lib/stations';
import type { DailyMean } from '../../src/lib/rolling';
import type { IsoTimestamp, LocalDate, TimeZone } from '../../src/lib/types';
import { dailyMeansAsOf, issueCutoff, weatherSettledAt, type HourlyAqLanded, type WeatherRun } from './as-of';

const OUT = join(process.cwd(), 'experiments', 'autofit-sg');
const TRAIN_FRAC = 0.6;
const VAL_FRAC = 0.2;
/** Rebuilt vs served baselines; above this a row counts as a mismatch. */
const MATCH_TOL = 0.01;
/**
 * The first target forecast after the partial-day fix (PRs #6/#7, landed
 * 2026-09-20). Before it, production's persistence deliberately carried today's
 * partial mean, so it SHOULD differ from the rebuilt complete-day value; those
 * rows are counted, not compared.
 */
const FIRST_FIXED_TARGET: LocalDate = '2026-09-21';
/** How far back the as-of PM2.5 rebuild reaches: the 7-day window plus room for gaps before the persistence anchor. */
const ASOF_LOOKBACK_DAYS = 30;
/** scripts/ingest/weather.ts's FORECAST_DAYS; `ingestion_runs.meta` does not record it. */
const WEATHER_FORECAST_DAYS = 1;

interface StoredPrediction {
  target_date: LocalDate;
  model: string;
  predicted_pm25: number;
  run_at: IsoTimestamp;
}

interface Row {
  target_date: LocalDate;
  location: string;
  pm25_target: number;
  features: SgFeatureRow;
  stored: { rolling_mean: number | null; persistence: number | null; cams: number | null };
}

const fmt = (x: number | null | undefined): string =>
  typeof x === 'number' && Number.isFinite(x) ? String(Number(x.toFixed(4))) : '';

function toCsv(header: readonly string[], rows: string[][]): string {
  return [header.join(','), ...rows.map((r) => r.join(','))].join('\n') + '\n';
}

async function main(): Promise<void> {
  const db = serviceClient();
  const locs = (await loadLocations(db)).filter((l) => l.slug.startsWith('sg-'));
  if (locs.length !== 5) throw new Error(`expected 5 Singapore locations, got ${locs.length}`);
  const stations = await loadStations(db, false);

  const tz = locs[0].timezone as TimeZone;
  const today = todayLocalDate(tz);
  if (!today) throw new Error(`no local date for ${tz}`);

  const runs: WeatherRun[] = (
    await selectAllPages<{ started_at: IsoTimestamp; finished_at: IsoTimestamp | null; meta: Record<string, unknown> | null }>(
      'ingest-weather runs',
      (f, t) =>
        db
          .from('ingestion_runs')
          .select('started_at, finished_at, meta')
          .eq('job', 'ingest-weather')
          .order('started_at')
          .range(f, t) as never,
    )
  )
    .filter((r) => r.meta?.dry_run !== true)
    .map((r) => ({
      startedAt: new Date(r.started_at),
      finishedAt: new Date(r.finished_at ?? r.started_at),
      pastDays: Number(r.meta?.past_days ?? 2),
      forecastDays: WEATHER_FORECAST_DAYS,
    }));
  if (runs.length === 0) throw new Error('no ingest-weather runs logged — cannot tell when weather settled');

  const rows: Row[] = [];
  const dropped: Record<string, number> = {};
  const drop = (why: string) => (dropped[why] = (dropped[why] ?? 0) + 1);
  const cutoffSource = { run_at: 0, scheduled: 0 };
  let weatherMissing = 0;

  for (const loc of locs) {
    const stationIds = stations.filter((s) => s.location_id === loc.id).map((s) => s.id);
    if (stationIds.length === 0) throw new Error(`${loc.slug}: no stations`);

    // Labels: today's final daily means.
    const aq = await selectAllPages<DailyMean>(`daily_aq ${loc.slug}`, (f, t) =>
      db.from('daily_aq').select('local_date, pm25_avg, hours_count').eq('location_id', loc.id).order('local_date').range(f, t) as never,
    );
    // Features: the hours, with when each first landed.
    const hourly = await selectAllPages<HourlyAqLanded>(`aq_observations ${loc.slug}`, (f, t) =>
      db
        .from('aq_observations')
        .select('station_id, observed_at, pm25_ugm3, ingested_at')
        .in('station_id', stationIds)
        .order('observed_at')
        .order('station_id')
        .range(f, t) as never,
    );
    const wx = await selectAllPages<DailyWeatherRow>(`daily_weather ${loc.slug}`, (f, t) =>
      db
        .from('daily_weather')
        .select(
          'local_date, temp_avg_c, wind_speed_avg_ms, wind_speed_max_ms, wind_dir_vector_deg, wind_dir_consistency, rh_avg_pct, precip_mm_total, blh_avg_m, hours_count',
        )
        .eq('location_id', loc.id)
        .eq('source', 'openmeteo')
        .order('local_date')
        .range(f, t) as never,
    );
    const wxSettled = new Map(wx.map((w) => [w.local_date, weatherSettledAt(w.local_date, tz, runs)]));
    const preds = await selectAllPages<StoredPrediction>(`predictions ${loc.slug}`, (f, t) =>
      db
        .from('predictions')
        .select('target_date, model, predicted_pm25, run_at')
        .eq('location_id', loc.id)
        .eq('horizon_days', 1)
        .in('model', ['cams', 'persistence', 'rolling_mean'])
        .order('target_date')
        .order('model')
        .range(f, t) as never,
    );
    const stored = new Map<string, StoredPrediction>();
    for (const p of preds) stored.set(`${p.target_date}|${p.model}`, p);

    for (const day of aq) {
      const target = day.local_date;
      if (target >= today) {
        drop('target is today or later (still partial)');
        continue;
      }
      if (day.hours_count < MIN_HOURS_FOR_SCORING) {
        drop('target under 12 hours');
        continue;
      }
      const asOf = addLocalDays(target, -1);
      const from = addLocalDays(target, -1 - ASOF_LOOKBACK_DAYS);
      if (!asOf || !from) throw new Error(`bad date ${target}`);

      const served = (m: string) => stored.get(`${target}|${m}`) ?? null;
      const runAt = (served('rolling_mean') ?? served('persistence') ?? served('cams'))?.run_at ?? null;
      const { cutoff, source } = issueCutoff(runAt, asOf, tz);
      cutoffSource[source] += 1;

      const means = dailyMeansAsOf(hourly, tz, cutoff, from, asOf);
      const wxKnown = wx.filter((w) => {
        const s = wxSettled.get(w.local_date);
        return s != null && s.getTime() <= cutoff.getTime();
      });
      const camsH1 = served('cams')?.predicted_pm25 ?? null;
      const result = buildSgFeatures(means, wxKnown, camsH1, asOf);
      assertNoLookahead(result, target, `${loc.slug} ${target}`);

      if (result.features.pm25_roll7 === null) {
        drop('no rolling_mean at the cutoff (control cannot predict)');
        continue;
      }
      if (result.features.wx_wind_avg_ms === null) weatherMissing += 1;
      rows.push({
        target_date: target,
        location: loc.slug,
        pm25_target: day.pm25_avg,
        features: result.features,
        stored: {
          rolling_mean: served('rolling_mean')?.predicted_pm25 ?? null,
          persistence: served('persistence')?.predicted_pm25 ?? null,
          cams: camsH1,
        },
      });
    }
  }

  /* -- self-check: the as-of rebuild == what production served ---------------
   * Both are meant to be what the run saw at its cutoff, so after the
   * partial-day fix they must agree. A mismatch means the rebuild (or the lag
   * definition) drifted from production — or an hour's value was revised in
   * place after the run, which the rebuild cannot undo. Either way, stop. */
  const blank = () => ({ compared: 0, mismatched: 0, maxAbs: 0, preFixSkipped: 0 });
  const check = { rolling_mean: blank(), persistence: blank() };
  const mismatches: string[] = [];
  for (const r of rows) {
    for (const [model, mine] of [
      ['rolling_mean', r.features.pm25_roll7],
      ['persistence', r.features.pm25_persist],
    ] as const) {
      const theirs = r.stored[model];
      if (theirs === null || mine === null) continue;
      if (r.target_date < FIRST_FIXED_TARGET) {
        check[model].preFixSkipped += 1;
        continue;
      }
      const d = Math.abs(theirs - mine);
      check[model].compared += 1;
      check[model].maxAbs = Math.max(check[model].maxAbs, d);
      if (d > MATCH_TOL) {
        check[model].mismatched += 1;
        mismatches.push(`${model} ${r.location} ${r.target_date}: served ${theirs.toFixed(3)} vs rebuilt ${mine.toFixed(3)}`);
      }
    }
  }

  /* -- split on shared calendar dates ------------------------------------------ */
  const dates = [...new Set(rows.map((r) => r.target_date))].sort();
  const nTrain = Math.floor(dates.length * TRAIN_FRAC);
  const nVal = Math.floor(dates.length * VAL_FRAC);
  const valDates = new Set(dates.slice(nTrain, nTrain + nVal));
  const testDates = new Set(dates.slice(nTrain + nVal));
  const firstTest = dates[nTrain + nVal];

  const sortKey = (a: Row, b: Row) =>
    a.target_date === b.target_date ? (a.location < b.location ? -1 : 1) : a.target_date < b.target_date ? -1 : 1;
  const loopRows = rows.filter((r) => !testDates.has(r.target_date)).sort(sortKey);
  const testRows = rows.filter((r) => testDates.has(r.target_date)).sort(sortKey);

  const keys = ['target_date', 'location'];
  const feats = (r: Row) => SG_FEATURE_COLUMNS.map((c) => fmt(r.features[c]));

  for (const sub of ['work', 'holdout', 'answers']) mkdirSync(join(OUT, sub), { recursive: true });
  // The first export put labels in holdout/; never leave them where a container can see them.
  for (const stale of ['test.csv', 'baselines.csv']) {
    const p = join(OUT, 'holdout', stale);
    if (existsSync(p)) {
      rmSync(p);
      console.log(`removed stale holdout/${stale}`);
    }
  }

  writeFileSync(
    join(OUT, 'work', 'train.csv'),
    toCsv(
      [...keys, ...SG_FEATURE_COLUMNS, 'pm25_target', 'fold'],
      loopRows.map((r) => [r.target_date, r.location, ...feats(r), fmt(r.pm25_target), valDates.has(r.target_date) ? '0' : '-1']),
    ),
  );
  writeFileSync(
    join(OUT, 'holdout', 'test_features.csv'),
    toCsv([...keys, ...SG_FEATURE_COLUMNS], testRows.map((r) => [r.target_date, r.location, ...feats(r)])),
  );
  const aSource = { served: 0, rebuilt: 0 };
  writeFileSync(
    join(OUT, 'answers', 'baselines.csv'),
    toCsv(
      [...keys, 'actual', 'rolling_mean', 'persistence', 'cams'],
      testRows.map((r) => {
        // A is the value production served; the rebuild stands in only where none was stored.
        aSource[r.stored.rolling_mean !== null ? 'served' : 'rebuilt'] += 1;
        return [
          r.target_date,
          r.location,
          fmt(r.pm25_target),
          fmt(r.stored.rolling_mean ?? r.features.pm25_roll7),
          fmt(r.stored.persistence ?? r.features.pm25_persist),
          fmt(r.stored.cams),
        ];
      }),
    ),
  );

  /* -- the files on disk, not the sets that wrote them ----------------------- */
  const header = (p: string) => readFileSync(p, 'utf8').split(/\r?\n/, 1)[0].split(',');
  const testHeader = header(join(OUT, 'holdout', 'test_features.csv'));
  for (const label of ['pm25_target', 'actual']) {
    if (testHeader.includes(label)) throw new Error(`LEAK: holdout/test_features.csv has a ${label} column`);
  }
  const holdoutFiles = readdirSync(join(OUT, 'holdout'));
  if (holdoutFiles.join() !== 'test_features.csv') throw new Error(`LEAK: holdout/ holds ${holdoutFiles.join(', ')}`);
  const trainDates = readFileSync(join(OUT, 'work', 'train.csv'), 'utf8').trim().split(/\r?\n/).slice(1).map((l) => l.split(',', 1)[0]);
  const late = trainDates.filter((d) => d >= firstTest);
  if (late.length > 0) throw new Error(`LEAK: work/train.csv has ${late.length} row(s) dated on or after the first test date ${firstTest}`);

  const span = (s: string[]) => ({ first: s[0], last: s[s.length - 1], days: s.length });
  const manifest = {
    generated_at: new Date().toISOString(),
    today_local: today,
    design: {
      control_A: 'rolling_mean as production served it (7-day mean of complete days before asOf)',
      treatment_B: 'autofit final model',
      horizon_days: 1,
      metric: 'MAE',
      decision_rule:
        'per-date mean |error| across 5 regions; paired D = MAE(B) - MAE(A); B wins if D < -2 SE, loses if D > +2 SE, else no evidence',
      inputs_B: `as of the asOf run's cutoff: PM2.5 complete days before asOf from hours landed by then; weather of asOf-${WEATHER_LAG_DAYS} (final at any run time; checked against the ingest log); CAMS h1 forecast`,
    },
    split: {
      train: span(dates.slice(0, nTrain)),
      validation: span(dates.slice(nTrain, nTrain + nVal)),
      test: span(dates.slice(nTrain + nVal)),
    },
    rows: {
      train: loopRows.filter((r) => !valDates.has(r.target_date)).length,
      validation: loopRows.filter((r) => valDates.has(r.target_date)).length,
      test: testRows.length,
    },
    dropped,
    cutoff_source: cutoffSource,
    rows_without_weather: weatherMissing,
    weather_runs: runs.length,
    control_A_source: aSource,
    self_check: { first_fixed_target: FIRST_FIXED_TARGET, tolerance: MATCH_TOL, ...check },
    mismatches,
    cams_missing_in_test: testRows.filter((r) => r.stored.cams === null).length,
  };
  writeFileSync(join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log(JSON.stringify(manifest, null, 2));

  if (mismatches.length > 0) {
    console.error(`\nSELF-CHECK FAILED: ${mismatches.length} post-fix value(s) differ from what production served by > ${MATCH_TOL}.`);
    process.exitCode = 2;
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
