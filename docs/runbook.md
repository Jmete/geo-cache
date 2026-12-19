# Operational Runbook

This runbook covers runtime configuration, migrations, rate limiting, and
troubleshooting for the geo-cache Worker.

## Configuration checklist

Bindings (wrangler.toml):
- D1: `DB`
- KV: `GEO_KV`
- Rate limiters: `GEOCODE_RATE_LIMITER_DEMO`, `GEOCODE_RATE_LIMITER_BASIC`, `GEOCODE_RATE_LIMITER_PRO`, `GEOCODE_RATE_LIMITER_SCALE`

Vars (wrangler.toml):
- `ALLOWED_ORIGINS` (comma-separated list, no spaces)
- `ALLOW_LOCALHOST_HOSTS` (optional, dev only)
- `LOG_GEOCODE_HITS` (optional)
- `GEONAMES_HOURLY_LIMIT` and `GEONAMES_DAILY_LIMIT` (shared provider attempts, default 800 and 8000)

Secrets (wrangler secret put):
- `GEONAMES_USERNAME`
- `API_KEY_HMAC_SECRET`

## Secrets and variables (Cloudflare)

Set secrets (per environment):
```
wrangler secret put GEONAMES_USERNAME
wrangler secret put API_KEY_HMAC_SECRET
```

Set vars in `wrangler.toml` for local dev only (the file is gitignored):
```
[vars]
ALLOWED_ORIGINS = "https://app.example.com,https://www.app.example.com"
# ALLOW_LOCALHOST_HOSTS = "true"  # dev only
# LOG_GEOCODE_HITS = "true"        # optional
```

## CI deploy (GitHub Actions)

The repo commits `wrangler.toml.template`. CI renders it into a temporary
`wrangler.toml` at deploy time using GitHub Actions Variables. Do not commit
`wrangler.toml` with IDs.

GitHub Actions Variables (non-secret):
- `D1_DATABASE_ID`
- `D1_DATABASE_NAME`
- `KV_NAMESPACE_ID`
- `KV_PREVIEW_ID`
- `RATE_LIMIT_NAMESPACE_ID_DEMO`
- `RATE_LIMIT_NAMESPACE_ID_BASIC`
- `RATE_LIMIT_NAMESPACE_ID_PRO`
- `RATE_LIMIT_NAMESPACE_ID_SCALE`
- `ALLOWED_ORIGINS`
- `CLOUDFLARE_ACCOUNT_ID`
- `ALLOW_LOCALHOST_HOSTS` (optional)
- `LOG_GEOCODE_HITS` (optional)

GitHub Actions Secrets:
- `CLOUDFLARE_API_TOKEN` needs Worker deployment and D1 edit permissions on the target account.

## D1 migrations

After CI passes on a push to `main`, the Deploy workflow applies pending SQL files
from `migrations/` to the remote `DB` binding in the generated Wrangler config.
An error stops the job before Worker deployment. Keep migrations compatible
with the running Worker because a failed deployment leaves applied migrations in place.

1. Push to `main` and open GitHub Actions → Deploy for that commit.
2. Check that **Apply D1 migrations** lists the applied files or reports no pending migrations.
3. Confirm **Deploy** succeeded and check `https://api.geocache.dev/health`.

Expect HTTP 200 and `status: "ok"`. The `uptimeMs` field measures time since
the first HTTP request handled by this Worker instance. It can reset when
Cloudflare routes a request to another instance. Use an external monitor
to measure service availability.

For local testing with a configured `wrangler.toml`, run
```
npx wrangler d1 migrations apply DB --local
```

## Rate limiting

The Worker enforces rate limiting for `POST /v1/geocode` using the
per-tier rate limiter bindings. Configure limits per environment in
`wrangler.toml`:
```
[[ratelimits]]
name = "GEOCODE_RATE_LIMITER_DEMO"
namespace_id = "ENTER_ID_HERE"

[ratelimits.simple]
limit = 30
period = 10

[[ratelimits]]
name = "GEOCODE_RATE_LIMITER_BASIC"
namespace_id = "ENTER_ID_HERE"

[ratelimits.simple]
limit = 1
period = 10

[[ratelimits]]
name = "GEOCODE_RATE_LIMITER_PRO"
namespace_id = "ENTER_ID_HERE"

[ratelimits.simple]
limit = 1
period = 10

[[ratelimits]]
name = "GEOCODE_RATE_LIMITER_SCALE"
namespace_id = "ENTER_ID_HERE"

[ratelimits.simple]
limit = 100
period = 10
```

When rate limited, the API returns HTTP 429 with
`{ error: { code: "RATE_LIMITED" } }`.
Adjust thresholds based on GeoNames quotas and expected traffic.

Before authentication the Worker also applies the scale binding per source IP
(100 requests per 10 seconds in the template), using a separate key prefix.
To block excess requests before Worker execution, configure the zone manually.

1. Open the geocache.dev zone in Cloudflare, then Security → Security rules → Create rule → Rate limiting rules.
2. Match `(http.host eq "api.geocache.dev" and starts_with(http.request.uri.path, "/v1/"))`.
3. Count per IP. Start at 120 requests in 10 seconds, block for 10 seconds and deploy. Adjust for shared clients.
4. Verify the rule is enabled and monitor Security Events for legitimate blocks.

## API key management

API keys are stored as HMAC-SHA256 hashes in D1 (table `api_keys`). Use
`scripts/issue-api-key.mjs` to issue, revoke, and rotate keys. The script
requires `API_KEY_HMAC_SECRET` in the environment and uses `wrangler d1 execute`
to write to D1. Active keys are cached in Worker memory for at most 60 seconds per isolate. Revocations can take that long to apply. Authentication never writes KV.

Issue a key:
```
API_KEY_HMAC_SECRET=your-secret \
node scripts/issue-api-key.mjs issue --tier demo --label "landing-page"
```

Revoke a key:
```
API_KEY_HMAC_SECRET=your-secret \
node scripts/issue-api-key.mjs revoke --key "<plaintext-key>"
```

Rotate a key:
```
API_KEY_HMAC_SECRET=your-secret \
node scripts/issue-api-key.mjs rotate --key "<plaintext-key>" --tier basic
```

## Logs and events

Structured logs (use `wrangler tail`) include:
- `request.start` / `request.complete` with `requestId`, `status`, `durationMs`
- `request.error` with categories: `auth`, `cors`, `validation`,
  `method_not_allowed`, `rate_limit`, `internal`
- `geocode.cache_hit` with `cache: kv|d1`
- `geocode.provider_call` and `geocode.provider_error`
- `geocode.fallback` for country-unresolved or relaxed-provider cases
- `geocode.event_error` if D1 event recording fails

Event logging (`geocode_events` table):
- Statuses: `hit`, `miss`, `resolved`, `ambiguous`, `error`
- Hit events are recorded only when `LOG_GEOCODE_HITS=true`
- `provider_response` is truncated to 2048 characters

## Troubleshooting

- 401 MISSING_API_KEY / INVALID_API_KEY:
  - Verify `API_KEY_HMAC_SECRET` is set in Cloudflare.
  - Verify the API key exists in D1 (`api_keys` table) and is active.
  - Confirm clients send `x-api-key`.
- 403 ORIGIN_NOT_ALLOWED:
  - Confirm the Origin is in `ALLOWED_ORIGINS` and has no extra spaces.
- 429 RATE_LIMITED:
  - Check rate limit configuration and adjust thresholds if needed.
- 502 PROVIDER_TIMEOUT / PROVIDER_ERROR:
  - Verify `GEONAMES_USERNAME` and GeoNames availability.
  - Check logs for `geocode.provider_error` and timeout category.
- D1 errors:
  - Re-run migrations and confirm tables exist.
- Cache discrepancies:
  - Confirm KV/D1 bindings are present and D1 rows exist for the key.

## Shared GeoNames budget

All keys using the same D1 database share **800 attempts in any rolling 60 minutes**
and **8,000 per UTC day**. Tier and IP request limits still apply to every request.
There is no daily allocation per key. These limits cover only this Worker's provider
calls. Each search, alias, fallback and retry reserves a slot before fetch, up to
three per request. Failures and interrupted reservations are never refunded.
KV hits, D1 hits and local dictionary answers need no provider slots.

The Worker returns HTTP 429 with the same delay in seconds in `Retry-After` and
`error.details.retryAfter`. Wait for the later of the blocking limits to clear.
Midnight resets daily usage only. Hourly slots expire individually, even across
midnight. A retry competes for capacity with other traffic. No manual reset is needed.

Set either limit to `"0"` for cache and dictionary only. Invalid limits also
disable provider work. In this mode midnight is a retry hint and service requires
a valid positive configuration. Missing variables use the defaults. A D1
reservation error stops the fetch. Check the migration before retrying.

### Release and verification

1. Verify both limits in `wrangler.toml.template`. Update any local config still
   overriding the old daily limit. Follow the CI deployment steps above and confirm
   `0005_geonames_hour.sql` applies before the new Worker starts.
2. The migration preserves today's counter. It treats untimed legacy attempts as
   recent for up to an hour and records writes by the old Worker during deployment.
   Prefer rollout after 01:00 UTC since the old daily counter may already have
   discarded yesterday's usage. Leave the tables and trigger intact on rollback.
3. Check the target D1 database in the Cloudflare console with this read-only query.
   Match the two caps to the deployed values. Expired rows and stale dates are
   excluded. The smaller remaining count is the current available capacity.
   No API keys, input text or provider credentials are returned.

```sql
WITH usage AS (
  SELECT (SELECT count(*) FROM geonames_hour
          WHERE expires_at > unixepoch('now', 'subsec')) AS hour_used,
         CASE WHEN day = date('now') THEN calls ELSE 0 END AS day_used
  FROM provider_budget WHERE provider = 'geonames'
)
SELECT datetime('now') AS utc, hour_used, max(0, 800 - hour_used) AS hour_left,
       day_used, max(0, 8000 - day_used) AS day_left
FROM usage;
```

4. During quiet traffic, use an authenticated client to request
   `Jeddah, Mecca Region, Saudi Arabia`. Confirm `geonames-local` and unchanged
   usage. Repeat a known cached location and confirm `cache.hit` and unchanged
   usage. Confirm the next uncached provider lookup adds one to three attempts.
   Check exhaustion locally with `npm run test -- src/providers/budget.test.ts src/integration/geocode.test.ts`
   to avoid consuming production quota.

## Event retention

Keep LOG_GEOCODE_HITS unset or false. Check the Worker Cron Trigger at 03:17 UTC. It removes up to 1,000 events older than 30 days per run. Large backlogs may take multiple days to clear.
