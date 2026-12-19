/**
 * GeoNames Provider Tests (F021)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { GeoNamesProvider } from './provider';
import { GeoNamesSession, ProviderTimeoutError } from './client';

const mockFetch = vi.fn();

describe('GeoNamesProvider (city search)', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetch);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('builds city query with populated places and fuzzy matching', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          totalResultsCount: 1,
          geonames: [
            {
              geonameId: 108410,
              countryCode: 'SA',
              countryName: 'Saudi Arabia',
              name: 'Riyadh',
              lat: '24.7136',
              lng: '46.6753',
              fcl: 'P',
              fcode: 'PPLC',
              adminName1: 'Riyadh Region',
            },
          ],
        }),
    });

    const provider = new GeoNamesProvider();

    await provider.search(
      { city: 'Riyadh', countryIso2: 'SA', granularityHint: 'city' },
      { timeout: 5000, credentials: { username: 'testuser' } }
    );

    expect(mockFetch).toHaveBeenCalledOnce();
    const calledUrl = mockFetch.mock.calls[0]?.[0] as string;
    expect(calledUrl).toContain('secure.geonames.org/searchJSON');
    expect(calledUrl).toContain('q=Riyadh');
    expect(calledUrl).toContain('country=SA');
    expect(calledUrl).toContain('featureClass=P');
    expect(calledUrl).toContain('fuzzy=0.8');
    expect(calledUrl).toContain('inclBbox=true');
    expect(calledUrl).toContain('maxRows=10');

    const fetchOptions = mockFetch.mock.calls[0]?.[1] as { signal?: AbortSignal };
    expect(fetchOptions?.signal).toBeInstanceOf(AbortSignal);
  });

  const config = { timeout: 5000, credentials: { username: 'testuser' } };
  const query = { city: 'Raniyah', admin1: 'Mecca Region', countryIso2: 'SA', granularityHint: 'city' } as const;
  const row = {
    geonameId: 1, countryCode: 'SA', name: 'Raniyah', lat: '21', lng: '42',
    fcl: 'P', fcode: 'PPL', adminCode1: '14',
  };

  it.each([
    { name: 'Raqiyah' }, { fcl: 'S', fcode: 'SCH' }, { fcode: 'PPLX' },
    { adminCode1: '10' }, { countryCode: 'EG' }, { lat: '95' }, { lng: '' },
  ])('rejects an unsafe city match %j and returns only its requested region', async patch => {
    mockFetch.mockResolvedValueOnce(Response.json({ geonames: [{ ...row, ...patch }] }));
    const result = await new GeoNamesProvider().search(query, config);
    expect(mockFetch).toHaveBeenCalledOnce();
    expect(mockFetch.mock.calls[0]?.[0]).toContain('adminCode1=14');
    expect(result.usedFallback).toBe(true);
    expect(result.candidates[0]?.featureCode).toBe('ADM1');
    expect(result.candidates[0]?.city).toBeUndefined();
  });

  it('uses the region code to disambiguate identical names', async () => {
    mockFetch.mockResolvedValueOnce(Response.json({ geonames: [
      { ...row, adminCode1: '10', geonameId: 2 }, row,
    ] }));
    const result = await new GeoNamesProvider().search(query, config);
    expect(result.candidates.map(c => c.providerId)).toEqual(['1']);
    expect(result.candidates[0]?.admin1).toBe('Mecca Region');
  });

  it('limits a city alias and region fallback to three distinct calls', async () => {
    mockFetch.mockImplementation(async () => Response.json({ geonames: [] }));
    await new GeoNamesProvider().search({
      ...query, city: 'Missing City', countryIso2: 'CA', admin1: 'Ontario',
    }, config);
    expect(mockFetch.mock.calls.map(([url]) => new URL(url).searchParams.get('q')))
      .toEqual(['Missing City', 'Missing', 'Ontario']);
  });

  it('counts elapsed time across calls', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(100);
    const session = new GeoNamesSession(7000);
    expect(await session.beginCall()).toBe(7000);
    now.mockReturnValue(7100);
    await expect(session.beginCall()).rejects.toThrow(ProviderTimeoutError);
  });

  it('maps GeoNames results to provider candidates with lat/lon and providerId', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          totalResultsCount: 1,
          geonames: [
            {
              geonameId: 108410,
              countryCode: 'SA',
              countryName: 'Saudi Arabia',
              name: 'Riyadh',
              lat: '24.7136',
              lng: '46.6753',
              fcl: 'P',
              fcode: 'PPLC',
              population: 4205961,
              adminName1: 'Riyadh Region',
            },
          ],
        }),
    });

    const provider = new GeoNamesProvider();
    const result = await provider.search(
      { city: 'Riyadh', countryIso2: 'SA', granularityHint: 'city' },
      { timeout: 5000, credentials: { username: 'testuser' } }
    );

    expect(result.candidates).toHaveLength(1);
    const candidate = result.candidates[0];
    if (!candidate) {
      throw new Error('Expected candidate to be defined');
    }
    expect(candidate.providerId).toBe('108410');
    expect(candidate.lat).toBeCloseTo(24.7136);
    expect(candidate.lon).toBeCloseTo(46.6753);
    expect(candidate.countryIso2).toBe('SA');
    expect(candidate.countryName).toBe('Saudi Arabia');
    expect(candidate.city).toBe('Riyadh');
    expect(candidate.admin1).toBe('Riyadh Region');
    expect(candidate.featureClass).toBe('P');
    expect(candidate.featureCode).toBe('PPLC');
  });

  it('throws ProviderTimeoutError on abort', async () => {
    const abortError = new Error('Aborted');
    abortError.name = 'AbortError';
    mockFetch.mockRejectedValueOnce(abortError);

    const provider = new GeoNamesProvider();

    await expect(
      provider.search(
        { city: 'Riyadh', countryIso2: 'SA', granularityHint: 'city' },
        { timeout: 10, credentials: { username: 'testuser' } }
      )
    ).rejects.toThrow(ProviderTimeoutError);
  });
});

describe('GeoNamesProvider (region search)', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetch);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('builds ADM1 query with feature class A and fuzzy matching', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          totalResultsCount: 1,
          geonames: [
            {
              geonameId: 108662,
              countryCode: 'CA',
              countryName: 'Canada',
              name: 'Ontario',
              lat: '23.9',
              lng: '45.0',
              fcl: 'A',
              fcode: 'ADM1',
              adminName1: 'Ontario',
            },
          ],
        }),
    });

    const provider = new GeoNamesProvider();

    await provider.search(
      { admin1: 'Ontario', countryIso2: 'CA', granularityHint: 'region' },
      { timeout: 5000, credentials: { username: 'testuser' } }
    );

    expect(mockFetch).toHaveBeenCalledOnce();
    const calledUrl = mockFetch.mock.calls[0]?.[0] as string;
    expect(calledUrl).toContain('secure.geonames.org/searchJSON');
    expect(calledUrl).toContain('q=Ontario');
    expect(calledUrl).toContain('country=CA');
    expect(calledUrl).toContain('featureClass=A');
    expect(calledUrl).toContain('featureCode=ADM1');
    expect(calledUrl).toContain('fuzzy=0.8');
    expect(calledUrl).toContain('inclBbox=true');
    expect(calledUrl).toContain('maxRows=10');
  });

  it('does not use a district as a region', async () => {
    mockFetch.mockResolvedValueOnce(Response.json({ geonames: [{
      geonameId: 1, countryCode: 'CA', name: 'Ontario', fcl: 'A',
      fcode: 'ADM2', lat: '51', lng: '-85',
    }] }));
    const result = await new GeoNamesProvider().search(
      { admin1: 'Ontario', countryIso2: 'CA', granularityHint: 'region' },
      { timeout: 5000, credentials: { username: 'testuser' } }
    );
    expect(result.candidates).toEqual([]);
    expect(mockFetch).toHaveBeenCalledOnce();
  });

  it('maps ADM1 results to admin1 candidates without city', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          totalResultsCount: 1,
          geonames: [
            {
              geonameId: 108662,
              countryCode: 'CA',
              countryName: 'Canada',
              name: 'Ontario',
              lat: '23.9',
              lng: '45.0',
              fcl: 'A',
              fcode: 'ADM1',
              adminName1: 'Ontario',
            },
          ],
        }),
    });

    const provider = new GeoNamesProvider();
    const result = await provider.search(
      { admin1: 'Ontario', countryIso2: 'CA', granularityHint: 'region' },
      { timeout: 5000, credentials: { username: 'testuser' } }
    );

    expect(result.candidates).toHaveLength(1);
    const candidate = result.candidates[0];
    if (!candidate) {
      throw new Error('Expected candidate to be defined');
    }
    expect(candidate.providerId).toBe('108662');
    expect(candidate.countryIso2).toBe('CA');
    expect(candidate.admin1).toBe('Ontario');
    expect(candidate.city).toBeUndefined();
    expect(candidate.featureClass).toBe('A');
    expect(candidate.featureCode).toBe('ADM1');
  });
});

describe('GeoNamesProvider (country search)', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetch);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('builds country query for country lookups', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          totalResultsCount: 0,
          geonames: [],
        }),
    });

    const provider = new GeoNamesProvider();
    const result = await provider.search(
      { countryIso2: 'SA', granularityHint: 'country' },
      { timeout: 5000, credentials: { username: 'testuser' } }
    );

    expect(result.candidates).toHaveLength(0);
    expect(mockFetch).toHaveBeenCalledOnce();
    const calledUrl = mockFetch.mock.calls[0]?.[0] as string;
    expect(calledUrl).toContain('secure.geonames.org/searchJSON');
    expect(calledUrl).toContain('q=Saudi+Arabia');
    expect(calledUrl).toContain('country=SA');
    expect(calledUrl).toContain('featureCode=PCLI');
    expect(calledUrl).toContain('featureCode=PCLD');
    expect(calledUrl).toContain('inclBbox=true');
    expect(calledUrl).toContain('maxRows=5');
  });

  it('treats multi granularity as country lookup', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          totalResultsCount: 1,
          geonames: [
            {
              geonameId: 102358,
              countryCode: 'SA',
              countryName: 'Saudi Arabia',
              name: 'Kingdom of Saudi Arabia',
              lat: '25',
              lng: '45',
              fcl: 'A',
              fcode: 'PCLI',
            },
          ],
        }),
    });

    const provider = new GeoNamesProvider();
    const result = await provider.search(
      { countryIso2: 'SA', granularityHint: 'multi' },
      { timeout: 5000, credentials: { username: 'testuser' } }
    );

    expect(mockFetch).toHaveBeenCalledOnce();
    const calledUrl = mockFetch.mock.calls[0]?.[0] as string;
    expect(calledUrl).toContain('secure.geonames.org/searchJSON');
    expect(calledUrl).toContain('q=Saudi+Arabia');
    expect(calledUrl).toContain('country=SA');
    expect(calledUrl).toContain('featureCode=PCLI');
    expect(calledUrl).toContain('featureCode=PCLD');
    expect(calledUrl).toContain('inclBbox=true');
    expect(calledUrl).toContain('maxRows=5');
    expect(result.candidates).toHaveLength(1);
    const candidate = result.candidates[0];
    if (!candidate) {
      throw new Error('Expected candidate to be defined');
    }
    expect(candidate.lat).toBeCloseTo(25);
    expect(candidate.lon).toBeCloseTo(45);
    expect(candidate.city).toBeUndefined();
    expect(candidate.admin1).toBeUndefined();
  });

  it('maps country results with bbox when available', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          totalResultsCount: 1,
          geonames: [
            {
              geonameId: 102358,
              countryCode: 'SA',
              countryName: 'Saudi Arabia',
              name: 'Kingdom of Saudi Arabia',
              lat: '25',
              lng: '45',
              fcl: 'A',
              fcode: 'PCLI',
              bbox: {
                west: '34',
                south: '16',
                east: '56',
                north: '32',
              },
            },
          ],
        }),
    });

    const provider = new GeoNamesProvider();
    const result = await provider.search(
      { countryIso2: 'SA', granularityHint: 'country' },
      { timeout: 5000, credentials: { username: 'testuser' } }
    );

    expect(result.candidates).toHaveLength(1);
    const candidate = result.candidates[0];
    if (!candidate) {
      throw new Error('Expected candidate to be defined');
    }
    expect(candidate.providerId).toBe('102358');
    expect(candidate.lat).toBeCloseTo(25);
    expect(candidate.lon).toBeCloseTo(45);
    expect(candidate.countryIso2).toBe('SA');
    expect(candidate.countryName).toBe('Saudi Arabia');
    expect(candidate.featureClass).toBe('A');
    expect(candidate.featureCode).toBe('PCLI');
    expect(candidate.bbox).toEqual([34, 16, 56, 32]);
    expect(candidate.admin1).toBeUndefined();
    expect(candidate.city).toBeUndefined();
  });

  it('maps dependent territory country records (Hong Kong/PCLD)', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          totalResultsCount: 1,
          geonames: [
            {
              geonameId: 1819730,
              countryCode: 'HK',
              countryName: 'Hong Kong',
              name: 'Hong Kong',
              lat: '22.2783',
              lng: '114.1747',
              fcl: 'A',
              fcode: 'PCLD',
            },
          ],
        }),
    });

    const provider = new GeoNamesProvider();
    const result = await provider.search(
      { countryIso2: 'HK', granularityHint: 'country' },
      { timeout: 5000, credentials: { username: 'testuser' } }
    );

    expect(result.candidates).toHaveLength(1);
    const candidate = result.candidates[0];
    if (!candidate) {
      throw new Error('Expected candidate to be defined');
    }
    expect(candidate.countryIso2).toBe('HK');
    expect(candidate.countryName).toBe('Hong Kong');
    expect(candidate.featureCode).toBe('PCLD');
    expect(candidate.city).toBeUndefined();
    expect(candidate.admin1).toBeUndefined();
  });
});
