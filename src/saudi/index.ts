import type { CacheKeyResult } from '../cache-key';
import { buildDisplayName } from '../canonical';
import { normalizeToken } from '../normalize';
import type { GeocodeResponse, GeoBbox } from '../types/api';
import regions from './regions.json';
import cities from './cities.json';

export function placeName(value: string): string {
  return normalizeToken(value).replace(/[\s'’\u0640\p{M}-]/gu, '');
}

function regionName(value: string): string {
  return placeName(value.replace(/\s+(region|province)$/i, '').replace(/^منطقة\s+/, ''));
}

function indexNames<T extends { name: string; aliases: string[] }>(
  rows: T[], normalize: (value: string) => string
) {
  const names = new Map<string, T>();
  for (const row of rows) {
    for (const name of [row.name, ...row.aliases]) names.set(normalize(name), row);
  }
  return names;
}

const byRegion = indexNames(regions, regionName);
const byCity = indexNames(cities, placeName);
const byCode = new Map(regions.map(region => [region.code, region]));

export function saudiRegion(name?: string) {
  return name ? byRegion.get(regionName(name)) : undefined;
}

export function localSaudiResult(text: string, { parsed, countryIso2, key }: CacheKeyResult): GeocodeResponse | null {
  if (countryIso2 !== 'SA') return null;
  const city = parsed.city ? byCity.get(placeName(parsed.city)) : undefined;
  const requested = saudiRegion(parsed.admin1);
  if (parsed.city && !city) return null;
  if (parsed.admin1 && (!requested || (city && city.code !== requested.code))) return null;

  const region = city ? byCode.get(city.code) : requested;
  const place = city ?? region ?? { lat: 25, lon: 45 };
  const names = {
    countryName: 'Saudi Arabia',
    ...(region && { admin1: region.name }),
    ...(city && { city: city.name }),
  };

  return {
    input: { raw: text },
    normalizedKey: key,
    canonical: { ...names, countryIso2: 'SA', displayName: buildDisplayName(names) },
    granularity: parsed.granularityHint,
    point: { lat: place.lat, lon: place.lon },
    ...(region && !city && { bbox: [...region.bbox] as GeoBbox }),
    confidence: 1,
    flags: parsed.isMultiArea ? { multiArea: true } : {},
    provider: 'geonames-local',
    cache: { hit: false },
  };
}
