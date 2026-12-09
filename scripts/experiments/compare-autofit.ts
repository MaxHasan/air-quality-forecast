/**
 * compare-autofit.ts — the A/B verdict for the autofit spin.
 *
 *   npx tsx scripts/experiments/compare-autofit.ts [path/to/test.predictions.csv]
 *
 * Reads experiments/autofit-sg/holdout/test_features.csv (the rows B predicted,
 * no labels), answers/baselines.csv (actuals and the baselines; never mounted
 * into a container) and autofit's predictions for test_features.csv (from
 * `autofit predict`, run only after the loop ended, in a container that mounts
 * holdout/ read-only). Predictions that carry target_date + location are
 * joined on them; otherwise they are taken in test_features.csv's row order.
 *
 * The decision rule was fixed before the data was exported (see manifest.json):
 *   per test date, the mean |error| across the 5 regions (regions move
 *   together, so the date is the independent unit); D = mean over dates of
 *   MAE_B(date) − MAE_A(date), with its paired standard error; B wins only if
 *   D < −2 SE, loses if D > +2 SE, otherwise "no evidence of a difference".
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { maeDifference } from '../../src/lib/regression';

const DIR = join(process.cwd(), 'experiments', 'autofit-sg');

function readCsv(path: string): Record<string, string>[] {
  const [head, ...lines] = readFileSync(path, 'utf8').trim().split(/\r?\n/);
  const cols = head.split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
  return lines.map((l) => {
    const v = l.split(',');
    return Object.fromEntries(cols.map((c, i) => [c, (v[i] ?? '').trim().replace(/^"|"$/g, '')]));
  });
}

const num = (s: string | undefined): number | null => {
  if (s === undefined || s === '') return null;
  const x = Number(s);
  return Number.isFinite(x) ? x : null;
};

type Model = 'A_rolling_mean' | 'B_autofit' | 'persistence' | 'cams';
const MODELS: Model[] = ['A_rolling_mean', 'B_autofit', 'persistence', 'cams'];

interface Row {
  date: string;
  location: string;
  actual: number;
  pred: Record<Model, number | null>;
}

function main(): void {
  const predsPath = process.argv[2] ?? join(DIR, 'scored', 'test.predictions.csv');
  const test = readCsv(join(DIR, 'holdout', 'test_features.csv'));
  const base = readCsv(join(DIR, 'answers', 'baselines.csv'));
  const preds = readCsv(predsPath);

  if (test.length !== base.length) throw new Error(`test_features.csv ${test.length} rows vs baselines.csv ${base.length}`);
  if (preds.length !== test.length) throw new Error(`${predsPath}: ${preds.length} rows, test_features.csv has ${test.length}`);

  // The prediction column: whatever autofit named it, it is the one column the
  // test file does not have (or, failing that, the last one).
  const predCols = Object.keys(preds[0]).filter((c) => !(c in test[0]));
  const predCol = predCols.find((c) => /pred|pm25_target/i.test(c)) ?? predCols[predCols.length - 1] ?? Object.keys(preds[0]).at(-1)!;
  const keyed = 'target_date' in preds[0] && 'location' in preds[0];

  const rows: Row[] = test.map((t, i) => {
    const b = base[i];
    if (b.target_date !== t.target_date || b.location !== t.location) throw new Error(`row ${i}: baselines out of order`);
    const p = keyed ? preds.find((r) => r.target_date === t.target_date && r.location === t.location) : preds[i];
    if (!p) throw new Error(`no autofit prediction for ${t.location} ${t.target_date}`);
    const actual = num(b.actual);
    if (actual === null) throw new Error(`row ${i}: no actual`);
    return {
      date: t.target_date,
      location: t.location,
      actual,
      pred: {
        A_rolling_mean: num(b.rolling_mean),
        B_autofit: num(p[predCol]),
        persistence: num(b.persistence),
        cams: num(b.cams),
      },
    };
  });

  /* -- row-level context table -------------------------------------------- */
  const stats = (m: Model, subset: Row[]) => {
    const ok = subset.filter((r) => r.pred[m] !== null);
    const err = ok.map((r) => (r.pred[m] as number) - r.actual);
    return {
      n: ok.length,
      mae: err.reduce((s, e) => s + Math.abs(e), 0) / ok.length,
      bias: err.reduce((s, e) => s + e, 0) / ok.length,
    };
  };
  const camsRows = rows.filter((r) => r.pred.cams !== null);
  const table = MODELS.map((m) => ({ model: m, all: stats(m, rows), camsDays: stats(m, camsRows) }));

  /* -- the verdict: per-date paired difference ---------------------------- */
  const paired = (b: Model, a: Model) => {
    const dates = [...new Set(rows.map((r) => r.date))].sort();
    const pb: { predicted: number; actual: number }[] = [];
    const pa: { predicted: number; actual: number }[] = [];
    for (const d of dates) {
      const day = rows.filter((r) => r.date === d && r.pred[a] !== null && r.pred[b] !== null);
      if (day.length === 0) continue;
      const mae = (m: Model) => day.reduce((s, r) => s + Math.abs((r.pred[m] as number) - r.actual), 0) / day.length;
      // maeDifference takes |predicted − actual| per item; a day's MAE against 0 is that day's MAE.
      pb.push({ predicted: mae(b), actual: 0 });
      pa.push({ predicted: mae(a), actual: 0 });
    }
    const res = maeDifference(pb, pa);
    if (!res || res.stdError === null) return { n: res?.n ?? 0, D: res?.difference ?? NaN, SE: NaN, call: 'not computable' };
    const z = res.difference / res.stdError;
    const call =
      z < -2 ? `${b} wins` : z > 2 ? `${b} loses` : 'no evidence of a difference';
    return { n: res.n, D: res.difference, SE: res.stdError, z, call };
  };

  const verdict = paired('B_autofit', 'A_rolling_mean');
  const context = {
    B_vs_cams: paired('B_autofit', 'cams'),
    A_vs_cams: paired('A_rolling_mean', 'cams'),
    B_vs_persistence: paired('B_autofit', 'persistence'),
  };

  const f = (x: number) => (Number.isFinite(x) ? x.toFixed(2) : '—');
  console.log(`Prediction column: ${predCol}  (${keyed ? 'joined on date+location' : 'aligned by row order'})`);
  console.log(`Test: ${rows.length} rows, ${new Set(rows.map((r) => r.date)).size} dates\n`);
  console.log('| model | MAE (all rows) | bias | n | MAE (CAMS days) | n |');
  console.log('|---|---|---|---|---|---|');
  for (const t of table)
    console.log(`| ${t.model} | ${f(t.all.mae)} | ${f(t.all.bias)} | ${t.all.n} | ${f(t.camsDays.mae)} | ${t.camsDays.n} |`);
  console.log(`\nVERDICT (B vs A, per-date paired): D = ${f(verdict.D)} ± ${f(verdict.SE)} SE over ${verdict.n} dates → ${verdict.call}`);
  for (const [k, v] of Object.entries(context))
    console.log(`  context ${k}: D = ${f(v.D)} ± ${f(v.SE)} SE over ${v.n} dates → ${v.call}`);

  writeFileSync(
    join(DIR, 'results.json'),
    JSON.stringify({ generated_at: new Date().toISOString(), predictions: predsPath, predCol, table, verdict, context }, null, 2) + '\n',
  );
}

main();
