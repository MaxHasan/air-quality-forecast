/**
 * TRAINABLE — the calibration script may only fit locations the app serves.
 *
 * Retiring jakarta-north (2026-09-20) took it out of LOCATIONS but left it in
 * the script's hand-written TRAINABLE list, so main()'s `LOCATIONS.find(...)`
 * threw `Unknown location slug jakarta-north` and `npm run calibrate` died
 * before printing anything. Nothing ran the script, so nothing noticed. These
 * checks run in `npm test`, which does not need the gitignored archives.
 */

import { describe, expect, it } from 'vitest';
import { NAFAS_ARCHIVES, TRAINABLE } from '../scripts/calibrate/fit-wind-model';
import { isRetiredLocation, locationBySlug, RETIRED_LOCATIONS } from '@/lib/stations';

describe('TRAINABLE', () => {
  it('resolves every slug to an active location', () => {
    for (const { slug } of TRAINABLE) {
      expect(locationBySlug(slug), `${slug} is trainable but not in LOCATIONS`).not.toBeNull();
      expect(isRetiredLocation(slug), `${slug} is trainable but retired`).toBe(false);
    }
  });

  it('drops a retired location without losing its archive mapping', () => {
    for (const { slug } of RETIRED_LOCATIONS) {
      expect(TRAINABLE.map((t) => t.slug)).not.toContain(slug);
    }
    expect(NAFAS_ARCHIVES.find((a) => a.slug === 'jakarta-north')?.file).toBe('nafas_north_jakarta.csv');
  });

  it('maps every archive slug to a location that is either active or retired', () => {
    // Anything else is a typo, and main() should keep throwing on it rather
    // than the filter quietly hiding it.
    for (const { slug } of NAFAS_ARCHIVES) {
      expect(locationBySlug(slug) !== null || isRetiredLocation(slug), `${slug} is unknown`).toBe(true);
    }
  });
});
