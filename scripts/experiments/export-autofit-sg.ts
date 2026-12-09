/**
 * export-autofit-sg.ts — the dataset for the autofit (TabPFN) A/B, Singapore only.
 *
 *   npx tsx --env-file=.env.local scripts/experiments/export-autofit-sg.ts
 *
 * Read-only against Supabase. Writes, under experiments/autofit-sg/:
 *   work/train.csv          train + validation rows, `fold` = -1 / 0. The ONLY
 *                           folder the autofit container can see.
 *   holdout/test.csv        the last 20% of dates. Never mounted into the loop.
 *   holdout/baselines.csv   per test row: actual, A (rolling_mean), persistence, CAMS.
 *   manifest.json           split dates, row counts, self-check results.
 *
 * A/B design (fixed before this ran): A = rolling_mean, B = autofit. Same test
 * rows, same target (daily mean on >=12h days), horizon 1, MAE. B sees only what
 * the 20:37 run on asOf = target − 1 has: PM2.5 before asOf, weather of asOf − 1,
 * the CAMS h1 forecast. See src/lib/features-sg.ts.
 *
 * Why Singapore only: data.gov.sg's licence permits storage and redisplay, and
 * autofit uploads every row to Prior Labs' API. Nafas (do-not-redistribute) and
 * WAQI-derived history stay home.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { serviceClient, selectAllPages, loadLocations } from '../lib/db';
import { addLocalDays, todayLocalDate } from '../../src/lib/format';
import { buildSgFeatures, SG_FEATURE_COLUMNS, type DailyWeatherRow, type SgFeatureRow } from '../../src/lib/features-sg';
import { MIN_HOURS_FOR_SCORING } from '../../src/lib/stations';
import type { DailyMean } from '../../src/lib/rolling';
import type { LocalDate, TimeZone } from '../../src/lib/types';

const OUT = join(process.cwd(), 'experiments', 'autofit-sg');
const TRAIN_FRAC = 0.6;
const VAL_FRAC = 0.2;
/** Stored vs recomputed baselines may differ by a late-revised hour; anything above this is reported. */
const MATCH_TOL = 0.01;

interface StoredPrediction {
  target_date: LocalDate;
  model: string;
  predicted_pm25: number;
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

function toCsv(header: string[], rows: string[][]): string {
  return [header.join(','), ...rows.map((r) => r.join(','))].join('\n') + '\n';
}

async function main(): Promise<void> {
  const db = serviceClient();
  const locs = (await loadLocations(db)).filter((l) => l.slug.startsWith('sg-'));
  if (locs.length !== 5) throw new Error(`expected 5 Singapore locations, got ${locs.length}`);

  const tz = locs[0].timezone as TimeZone;
  const today = todayLocalDate(tz);
  if (!today) throw new Error(`no local date for ${tz}`);

  const rows: Row[] = [];
  const dropped: Record<string, number> = {};
  const drop = (why: string) => (dropped[why] = (dropped[why] ?? 0) + 1);

  for (const loc of locs) {
    const aq = await selectAllPages<DailyMean>(`daily_aq ${loc.slug}`, (f, t) =>
      db
        .from('daily_aq')
        .select('local_date, pm25_avg, hours_count')
        .eq('location_id', loc.id)
        .order('local_date')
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
    const preds = await selectAllPages<StoredPrediction>(`predictions ${loc.slug}`, (f, t) =>
      db
        .from('predictions')
        .select('target_date, model, predicted_pm25')
        .eq('location_id', loc.id)
        .eq('horizon_days', 1)
        .in('model', ['cams', 'persistence', 'rolling_mean'])
        .order('target_date')
        .order('model')
        .range(f, t) as never,
    );
    const stored = new Map<string, number>();
    for (const p of preds) stored.set(`${p.target_date}|${p.model}`, p.predicted_pm25);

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
      if (!asOf) throw new Error(`bad date ${target}`);

      const camsH1 = stored.get(`${target}|cams`) ?? null;
      const { features, newestInputDate } = buildSgFeatures(aq, wx, camsH1, asOf);

      // Leakage guard: nothing but the CAMS forecast may come from asOf or later.
      if (newestInputDate !== null && newestInputDate >= asOf) {
        throw new Error(`LEAK: ${loc.slug} ${target} read an input dated ${newestInputDate} (asOf ${asOf})`);
      }
      if (features.pm25_roll7 === null) {
        drop('no rolling_mean (control cannot predict)');
        continue;
      }
      rows.push({
        target_date: target,
        location: loc.slug,
        pm25_target: day.pm25_avg,
        features,
        stored: {
          rolling_mean: stored.get(`${target}|rolling_mean`) ?? null,
          persistence: stored.get(`${target}|persistence`) ?? null,
          cams: camsH1,
        },
      });
    }
  }

  /* -- self-check: recomputed baselines == what production served -------------- */
  const check = { rolling_mean: { compared: 0, mismatched: 0, maxAbs: 0 }, persistence: { compared: 0, mismatched: 0, maxAbs: 0 } };
  const mismatches: string[] = [];
  for (const r of rows) {
    for (const [model, mine] of [
      ['rolling_mean', r.features.pm25_roll7],
      ['persistence', r.features.pm25_persist],
    ] as const) {
      const theirs = r.stored[model];
      if (theirs === null || mine === null) continue;
      const d = Math.abs(theirs - mine);
      check[model].compared += 1;
      check[model].maxAbs = Math.max(check[model].maxAbs, d);
      if (d > MATCH_TOL) {
        check[model].mismatched += 1;
        mismatches.push(`${model} ${r.location} ${r.target_date}: stored ${theirs.toFixed(3)} vs recomputed ${mine.toFixed(3)}`);
      }
    }
  }

  /* -- split on shared calendar dates ------------------------------------------ */
  const dates = [...new Set(rows.map((r) => r.target_date))].sort();
  const nTrain = Math.floor(dates.length * TRAIN_FRAC);
  const nVal = Math.floor(dates.length * VAL_FRAC);
  const trainDates = new Set(dates.slice(0, nTrain));
  const valDates = new Set(dates.slice(nTrain, nTrain + nVal));
  const testDates = new Set(dates.slice(nTrain + nVal));
  for (const d of testDates) if (trainDates.has(d) || valDates.has(d)) throw new Error(`LEAK: ${d} in two splits`);

  const featureHeader = SG_FEATURE_COLUMNS as readonly string[];
  const lineOf = (r: Row) => [r.target_date, r.location, ...SG_FEATURE_COLUMNS.map((c) => fmt(r.features[c])), fmt(r.pm25_target)];
  const header = ['target_date', 'location', ...featureHeader, 'pm25_target'];

  const loopRows = rows.filter((r) => !testDates.has(r.target_date));
  const testRows = rows.filter((r) => testDates.has(r.target_date));
  const sortKey = (a: Row, b: Row) =>
    a.target_date === b.target_date ? (a.location < b.location ? -1 : 1) : a.target_date < b.target_date ? -1 : 1;
  loopRows.sort(sortKey);
  testRows.sort(sortKey);

  mkdirSync(join(OUT, 'work'), { recursive: true });
  mkdirSync(join(OUT, 'holdout'), { recursive: true });

  writeFileSync(
    join(OUT, 'work', 'train.csv'),
    toCsv([...header, 'fold'], loopRows.map((r) => [...lineOf(r), valDates.has(r.target_date) ? '0' : '-1'])),
  );
  writeFileSync(join(OUT, 'holdout', 'test.csv'), toCsv(header, testRows.map(lineOf)));
  writeFileSync(
    join(OUT, 'holdout', 'baselines.csv'),
    toCsv(
      ['target_date', 'location', 'actual', 'rolling_mean', 'persistence', 'cams'],
      testRows.map((r) => [
        r.target_date,
        r.location,
        fmt(r.pm25_target),
        fmt(r.features.pm25_roll7),
        fmt(r.features.pm25_persist),
        fmt(r.stored.cams),
      ]),
    ),
  );

  // Final guard: no test date may appear in the folder the loop can see.
  for (const r of loopRows) if (testDates.has(r.target_date)) throw new Error(`LEAK: test date ${r.target_date} in work/`);

  const span = (s: Set<string>) => {
    const a = [...s].sort();
    return { first: a[0], last: a[a.length - 1], days: a.length };
  };
  const manifest = {
    generated_at: new Date().toISOString(),
    today_local: today,
    design: {
      control_A: 'rolling_mean (7-day mean of complete days before asOf)',
      treatment_B: 'autofit final model',
      horizon_days: 1,
      metric: 'MAE',
      decision_rule: 'per-date mean |error| across 5 regions; paired D = MAE(B) - MAE(A); B wins if D < -2 SE, loses if D > +2 SE, else no evidence',
      inputs_B: 'PM2.5 before asOf, weather of asOf-1, CAMS h1 forecast',
    },
    split: { train: span(trainDates), validation: span(valDates), test: span(testDates) },
    rows: { train: loopRows.length - [...loopRows].filter((r) => valDates.has(r.target_date)).length, validation: loopRows.filter((r) => valDates.has(r.target_date)).length, test: testRows.length },
    dropped,
    self_check: check,
    mismatches,
    cams_missing_in_test: testRows.filter((r) => r.stored.cams === null).length,
  };
  writeFileSync(join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log(JSON.stringify(manifest, null, 2));

  if (mismatches.length > 0) {
    console.error(`\nSELF-CHECK: ${mismatches.length} baseline value(s) differ from production by > ${MATCH_TOL}.`);
    process.exitCode = 2;
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
