import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ingestAirGradient } from '../scripts/ingest/aq';
import type { StationRecord } from '../scripts/lib/db';
import { fetchJson } from '../scripts/lib/http';
import { RunLog } from '../scripts/lib/run-log';

vi.mock('../scripts/lib/http', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../scripts/lib/http')>()),
  fetchJson: vi.fn(),
}));

/**
 * The outage this guards against: every seeded station left the world payload
 * and the run still closed `ok` with 0 rows, for as long as nobody looked.
 */

const NOW = new Date('2026-12-29T22:08:00Z');

function station(id: number, sourceId: string): StationRecord {
  return {
    id,
    location_id: 1,
    source: 'airgradient',
    source_station_id: sourceId,
    name: `station ${sourceId}`,
    is_active: true,
    last_seen_at: null,
    created_at: '2026-08-18T00:00:00Z',
  };
}

const STATIONS = [station(1, '84702'), station(2, '199980')];

function row(locationId: number, over: Record<string, unknown> = {}) {
  return { locationId, pm02: 40, rhum: 70, timestamp: '2026-12-29T22:07:00Z', offline: false, ...over };
}

async function poll(payload: unknown, job: 'ingest-aq' | 'ingest-airgradient' = 'ingest-airgradient') {
  vi.mocked(fetchJson).mockResolvedValue({ ok: true, status: 200, data: payload } as never);
  const run = new RunLog(job, { dryRun: true });
  const rows = await ingestAirGradient(run, STATIONS, NOW, new Map());
  run.upserted(rows.length);
  return { run, rows };
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('ingestAirGradient — a source that yields nothing is not ok', () => {
  it('errors the AirGradient-only job when every configured station is missing', async () => {
    const { run, rows } = await poll([row(59288)]);
    expect(rows).toEqual([]);
    expect(run.failureCount).toBe(1);
    expect(run.status()).toBe('error');
    expect(await run.finish()).toBe(1);
    expect(vi.mocked(console.error).mock.calls.flat().join('\n')).toContain('84702, 199980');
  });

  it('leaves ingest-aq partial, exiting 0, so the other sources still roll up', async () => {
    const { run } = await poll([row(59288)], 'ingest-aq');
    run.upserted(165); // WAQI + Singapore
    expect(run.status()).toBe('partial');
    expect(await run.finish()).toBe(0);
  });

  it('fails when stations are present but none is usable', async () => {
    const { run } = await poll([row(84702, { pm02: null }), row(199980, { timestamp: '2026-12-28T06:00:00Z' })]);
    expect(run.status()).toBe('error');
    const printed = vi.mocked(console.error).mock.calls.flat().join('\n');
    expect(printed).toContain('84702 no-pm25');
    expect(printed).toContain('199980 stale');
  });

  it('stays ok when only some stations are missing', async () => {
    const { run, rows } = await poll([row(199980)]);
    expect(rows).toHaveLength(1);
    expect(run.failureCount).toBe(0);
    expect(run.status()).toBe('ok');
  });
});
