import { describe, expect, it } from 'vitest';
import { generateCacheKey } from '../cache-key';
import { resolveGeocode } from '../geocode';
import { localSaudiResult } from './index';
import cities from './cities.json';
import regions from './regions.json';

describe('Saudi gazetteer', () => {
  it('resolves all regions and cities in their own bounding boxes without storage or fetch', async () => {
    const deps = { kv: {} as KVNamespace, db: {} as D1Database, geonamesUsername: '' };
    expect(regions).toHaveLength(13);
    expect(cities).toHaveLength(24);
    for (const region of regions) {
      const area = await resolveGeocode(region.name + ', KSA', deps);
      expect(area.granularity).toBe('region');
      expect(area.bbox).toEqual(region.bbox);
      if (!area.bbox) throw new Error('Missing region bbox');
      const [west, south, east, north] = area.bbox;
      for (const city of cities.filter(c => c.code === region.code)) {
        for (const name of [city.name, ...city.aliases]) {
          const result = await resolveGeocode(`${name}, ${region.name}, SA`, deps);
          expect(result.canonical.city).toBe(city.name);
          expect(result.canonical.admin1).toBe(region.name);
          if (!result.point) throw new Error('Missing city point');
          expect(result.point.lon).toBeGreaterThanOrEqual(west);
          expect(result.point.lon).toBeLessThanOrEqual(east);
          expect(result.point.lat).toBeGreaterThanOrEqual(south);
          expect(result.point.lat).toBeLessThanOrEqual(north);
        }
      }
    }
  });

  it('supports Arabic and alternate spellings without overriding conflicting input', () => {
    const lookup = (text: string) => localSaudiResult(text, generateCacheKey(text));
    expect(lookup('جدة، منطقة مكة المكرمة، السعودية')?.canonical.city).toBe('Jeddah');
    expect(lookup('منطقة الرياض، السعودية')?.granularity).toBe('region');
    expect(lookup('Al Madinah Region, KSA')?.canonical.admin1).toBe('Medina Region');
    expect(lookup('Jeddah, Riyadh Region, SA')).toBeNull();
    expect(lookup('Jeddah, Egypt')).toBeNull();
    expect(lookup('Multiple Areas, SA')?.flags.multiArea).toBe(true);
  });
});
