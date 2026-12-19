# Geo-Cache API (v1)

## Overview

- Endpoint: `POST /v1/geocode`
- Auth: `x-api-key` header required for all `/v1/*` routes
- Content-Type: `application/json`
- CORS: allowlist enforced by `ALLOWED_ORIGINS`

## Request

```
{
  "text": "Riyadh, Saudi Arabia"
}
```

Rules:
- `text` is required and must be 1-512 characters.
- Missing/empty/invalid JSON returns a 400 error with a standard error body.

## Response (success)

```
{
  "input": {
    "raw": "Riyadh, Saudi Arabia"
  },
  "normalizedKey": "SA||riyadh|",
  "canonical": {
    "countryIso2": "SA",
    "countryName": "Saudi Arabia",
    "admin1": "Riyadh Region",
    "city": "Riyadh",
    "displayName": "Riyadh, Riyadh Region, Saudi Arabia"
  },
  "granularity": "city",
  "point": { "lat": 24.68773, "lon": 46.72185 },
  "confidence": 1,
  "flags": {},
  "provider": "geonames-local",
  "cache": { "hit": false }
}
```

Notes:
- `point`/`bbox` can be omitted if not available.
- `confidence` is always clamped to `[0,1]`.
- `cache.hit=true` on KV/D1 cache hits.

## Response (error)

```
{
  "error": {
    "code": "MISSING_TEXT",
    "message": "text is required"
  }
}
```

Status codes include: 400, 401, 403, 405, 429, 500, 502. Honor `Retry-After` on 429 when present. For a shared GeoNames budget pause,
`error.details.retryAfter` gives the same delay in seconds until both the rolling
hour and UTC day allow another attempt. Cache and local dictionary hits remain
available under the usual request rate limits. Back off on 502.

## Next.js usage example

Server action (App Router):

```
'use server'

export async function geocode(text: string) {
  const res = await fetch(process.env.GEOCODE_URL ?? 'https://api.geocache.dev/v1/geocode', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': process.env.GEOCODE_API_KEY ?? ''
    },
    body: JSON.stringify({ text })
  })

  if (!res.ok) {
    const errorBody = await res.json().catch(() => ({}))
    throw new Error(`Geocode failed (${res.status}) ${JSON.stringify(errorBody)}`)
  }

  return res.json()
}
```

Route handler (App Router) alternative:

```
export async function POST(req: Request) {
  const { text } = await req.json()

  const res = await fetch('https://api.geocache.dev/v1/geocode', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': process.env.GEOCODE_API_KEY ?? ''
    },
    body: JSON.stringify({ text })
  })

  return new Response(await res.text(), {
    status: res.status,
    headers: { 'content-type': 'application/json' }
  })
}
```

## Rendering rules by granularity

- `city`: render a city marker only if `point` exists. Label using `canonical.displayName`.
- `region`: render a region marker at `point` (if available); label as `"Region, Country"`.
- `country`: render a country marker at `point` (country centroid when available).
- `multi`: render a country-level marker and show a "Multiple Areas" disclaimer; do not imply a specific city.

When `flags.ambiguous=true`, consider a lower-confidence UI treatment (lighter marker, tooltip, or explicit warning).

## Caching expectations

- [Saudi dictionary](saudi-data.md) matches return `geonames-local` and bypass storage after authentication. Include the country, for example `جدة، منطقة مكة المكرمة، السعودية`. A single token is interpreted as a country.
- For city lookups, check granularity before using the coordinates. A city miss may return the requested region with `flags.providerFallback=true`.
- KV holds unresolved, ambiguous, mismatched and region fallback results for 24 hours. Strong remote matches persist in D1 and are cached in KV for 30 days. Provider errors are never stored as locations.
- A KV or D1 hit reports `cache.hit=true`. The Worker always echoes the current request text. Storage uses a private `geo:v2:` prefix. Treat the public `normalizedKey` as opaque.

## TenderScore integration

Release the updated Worker before rebuilding and restarting TenderScore's server and worker.

1. Retry one questionable place from the admin places list. An individual retry or manual spelling bypasses the local response cache. The Worker still enforces its own cache and budget.
2. Inspect the returned name, region and granularity. A region fallback must never appear as a verified city.
3. Bulk retries reuse current answers and cached spellings. Older cache versions refresh only on demand. Existing approved coordinates remain unchanged until deliberately reprocessed.
