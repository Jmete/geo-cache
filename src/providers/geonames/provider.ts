/**
 * GeoNames Provider (F021/F022/F023)
 *
 * Implements city-level, ADM1 region-level, and country-level GeoNames search.
 */

import type {
  Provider,
  ProviderConfig,
  ProviderQuery,
  ProviderSearchResult,
} from '../types';
import type { GeoBbox, ProviderCandidate } from '../../types/api';
import { placeName, saudiRegion } from '../../saudi';
import { tokenSimilarity } from '../../scoring';
import { getCountryName } from '../../country';
import {
  GeoNamesSession,
  ProviderFetchError,
  searchCountryPCLI,
  searchAdmin1,
  searchCity,
  type GeoNamesConfig,
  type GeoNamesSearchResult,
} from './client';

function toGeoNamesConfig(config: ProviderConfig): GeoNamesConfig {
  const username = config.credentials.username;
  if (!username) {
    throw new ProviderFetchError('Missing GeoNames username');
  }

  return {
    username,
    timeout: config.timeout,
  };
}

function mapBaseCandidate(
  result: GeoNamesSearchResult,
  fallbackCountryIso2: string
): ProviderCandidate | null {
  const lat = Number(result.lat);
  const lon = Number(result.lng);

  if (!result.lat?.trim() || !result.lng?.trim() ||
      !Number.isFinite(lat) || !Number.isFinite(lon) ||
      Math.abs(lat) > 90 || Math.abs(lon) > 180 ||
      result.countryCode?.toUpperCase() !== fallbackCountryIso2) {
    return null;
  }

  if (typeof result.geonameId !== 'number') {
    return null;
  }

  const countryIso2 = result.countryCode.toUpperCase();
  const countryName = result.countryName?.trim() || countryIso2;

  const candidate: ProviderCandidate = {
    providerId: String(result.geonameId),
    lat,
    lon,
    countryIso2,
    countryName,
  };

  if (result.fcl) {
    candidate.featureClass = result.fcl;
  }

  if (result.fcode) {
    candidate.featureCode = result.fcode;
  }

  if (typeof result.population === 'number') {
    candidate.population = result.population;
  }

  const bbox = parseGeoNamesBbox(result.bbox);
  if (bbox) {
    candidate.bbox = bbox;
  }

  return candidate;
}

function parseGeoNamesBbox(
  bbox: GeoNamesSearchResult['bbox']
): GeoBbox | undefined {
  if (!bbox) {
    return undefined;
  }

  const west = Number(bbox.west);
  const south = Number(bbox.south);
  const east = Number(bbox.east);
  const north = Number(bbox.north);

  if (
    !Number.isFinite(west) ||
    !Number.isFinite(south) ||
    !Number.isFinite(east) ||
    !Number.isFinite(north)
  ) {
    return undefined;
  }

  return [west, south, east, north];
}

function mapCityCandidate(
  result: GeoNamesSearchResult,
  fallbackCountryIso2: string
): ProviderCandidate | null {
  const candidate = mapBaseCandidate(result, fallbackCountryIso2);
  if (!candidate) {
    return null;
  }

  const city = result.name?.trim();
  const admin1 = result.adminName1?.trim();

  if (admin1) {
    candidate.admin1 = admin1;
  }

  if (city) {
    candidate.city = city;
  }

  return candidate;
}

function mapAdmin1Candidate(
  result: GeoNamesSearchResult,
  fallbackCountryIso2: string
): ProviderCandidate | null {
  const candidate = mapBaseCandidate(result, fallbackCountryIso2);
  if (!candidate) {
    return null;
  }

  const admin1 = result.adminName1?.trim() || result.name?.trim();
  if (admin1) {
    candidate.admin1 = admin1;
  }

  return candidate;
}

function mapCountryCandidate(
  result: GeoNamesSearchResult,
  fallbackCountryIso2: string
): ProviderCandidate | null {
  return mapBaseCandidate(result, fallbackCountryIso2);
}

function matchesName(requested: string, actual?: string): boolean {
  if (!actual) return false;
  const a = placeName(requested);
  const b = placeName(actual);
  return !!a && (a === b || tokenSimilarity(a, b) >= 0.9);
}

export class GeoNamesProvider implements Provider {
  constructor(private readonly session?: GeoNamesSession) {}

  readonly name = 'geonames';

  async search(
    query: ProviderQuery,
    config: ProviderConfig
  ): Promise<ProviderSearchResult> {
    const session = this.session ?? new GeoNamesSession(config.timeout);
    const geoNamesConfig = { ...toGeoNamesConfig(config), session };
    const region = query.countryIso2 === 'SA' ? saudiRegion(query.admin1) : undefined;
    const citySearch = query.granularityHint === 'city';
    if (citySearch && query.city) {
      const alias = query.city.replace(/^city of\s+|\s+city$/gi, '').trim();
      const variants = new Set([query.city, alias]);
      for (const city of variants) {
        if (!city || !session.remaining) continue;
        const results = await searchCity(city, query.countryIso2, geoNamesConfig,
          region ? { adminCode1: region.code } : {});
        const candidates = results
          .filter(row => row.fcl === 'P' && /^(PPL|PPLA[2-5]?|PPLC|PPLL)$/.test(row.fcode))
          .filter(row => matchesName(city, row.name))
          .filter(row => {
            if (!query.admin1) return true;
            if (!region) return matchesName(query.admin1, row.adminName1);
            return (row.adminCode1 ?? saudiRegion(row.adminName1)?.code) === region.code;
          })
          .map(row => mapCityCandidate(row, query.countryIso2))
          .filter((candidate): candidate is ProviderCandidate => candidate !== null);
        if (candidates.length) {
          if (region) for (const candidate of candidates) candidate.admin1 = region.name;
          const exact = candidates.filter(c => placeName(c.city ?? '') === placeName(city));
          return {
            candidates: exact.length ? exact : candidates,
            usedFallback: city !== query.city,
          };
        }
      }
    }

    if (region) {
      return {
        candidates: [{
          countryIso2: 'SA', countryName: 'Saudi Arabia', admin1: region.name,
          lat: region.lat, lon: region.lon, bbox: [...region.bbox] as GeoBbox,
          featureClass: 'A', featureCode: 'ADM1', providerId: String(region.id),
        }],
        usedFallback: citySearch,
      };
    }

    if (query.admin1 && session.remaining) {
      const results = await searchAdmin1(query.admin1, query.countryIso2, geoNamesConfig);
      const candidates = results
        .filter(row => row.fcl === 'A' && row.fcode === 'ADM1')
        .filter(row => matchesName(query.admin1 ?? '', row.adminName1 || row.name))
        .map(row => mapAdmin1Candidate(row, query.countryIso2))
        .filter((candidate): candidate is ProviderCandidate => candidate !== null);
      return { candidates, usedFallback: citySearch };
    }

    if (query.granularityHint === 'country' || query.granularityHint === 'multi') {
      const countryQuery =
        getCountryName(query.countryIso2) ?? query.countryIso2;
      const result = await searchCountryPCLI(countryQuery, geoNamesConfig, {
        expectedCountryIso2: query.countryIso2,
      });
      if (!result) {
        return { candidates: [], usedFallback: false };
      }

      const candidate = mapCountryCandidate(result, query.countryIso2);
      return candidate
        ? { candidates: [candidate], usedFallback: false }
        : { candidates: [], usedFallback: false };
    }

    return { candidates: [], usedFallback: false };
  }
}
