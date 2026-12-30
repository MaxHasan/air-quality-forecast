import { describe, expect, it } from 'vitest';
import { describeOutage } from '../scripts/lib/openmeteo';

describe('describeOutage', () => {
  it('is silent when nothing failed, or only some locations did', () => {
    expect(describeOutage(11, {})).toBeNull();
    expect(describeOutage(11, { weather: 10, cams: 1 })).toBeNull();
  });

  it('names an endpoint that failed everywhere, even if the other was fine', () => {
    const out = describeOutage(11, { cams: 11, weather: 2 });
    expect(out).toContain('cams');
    expect(out).not.toContain('weather');
  });

  it('does not call an empty location list an outage', () => {
    expect(describeOutage(0, {})).toBeNull();
  });
});
