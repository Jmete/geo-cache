import { ProviderLimitError, reserveGeoNamesCall } from './providers/budget';
import { pruneEvents } from './events';
import { Hono } from 'hono';
import {
  emptyTextError,
  internalError,
  invalidJsonError,
  invalidRequestError,
  methodNotAllowedError,
  missingTextError,
  providerError,
  providerTimeoutError,
  rateLimitedError,
  textTooLongError,
} from './errors';
import { authMiddleware } from './middleware/auth';
import { corsMiddleware } from './middleware/cors';
import { requestContextMiddleware } from './middleware/request-context';
import { resolveGeocode } from './geocode';
import { ProviderFetchError, ProviderTimeoutError } from './providers';
import type { AppBindings } from './types/app';
import type { ApiKeyTier } from './db/schema';
import type { RateLimit, Env } from './env.d';

const app = new Hono<AppBindings>();
const MAX_TEXT_LENGTH = 512;
const BASE_ALLOWED_HOSTS = new Set(['api.geocache.dev']);
const DEV_ALLOWED_HOSTS = new Set(['localhost', '127.0.0.1']);
// The Workers clock can read zero during module initialization.
let firstRequestAt: number | undefined;

function getRateLimiterForTier(env: Env, tier: ApiKeyTier): RateLimit {
  switch (tier) {
    case 'demo':
      return env.GEOCODE_RATE_LIMITER_DEMO;
    case 'basic':
      return env.GEOCODE_RATE_LIMITER_BASIC;
    case 'pro':
      return env.GEOCODE_RATE_LIMITER_PRO;
    case 'scale':
      return env.GEOCODE_RATE_LIMITER_SCALE;
    default:
      return env.GEOCODE_RATE_LIMITER_BASIC;
  }
}

app.use('*', async (c, next) => {
  firstRequestAt ??= Date.now();
  const hostname = new URL(c.req.url).hostname;
  const allowLocalhost = c.env.ALLOW_LOCALHOST_HOSTS === 'true';
  const isAllowed =
    BASE_ALLOWED_HOSTS.has(hostname) ||
    (allowLocalhost && DEV_ALLOWED_HOSTS.has(hostname));

  if (!isAllowed) {
    return c.text('Not found', 404);
  }
  return next();
});
app.use('*', requestContextMiddleware);
app.use('*', corsMiddleware);
// Separate key space from per-tier quotas. Cloudflare supplies this header at the edge.
app.use('/v1/*', async (c, next) => {
  const ip = c.req.header('CF-Connecting-IP');
  if (ip) {
    const { success } = await c.env.GEOCODE_RATE_LIMITER_SCALE.limit({ key: `ip:${ip}` });
    if (!success) return c.json(rateLimitedError(), 429);
  }
  return next();
});
app.use('/v1/*', authMiddleware);
app.use('/v1/geocode', async (c, next) => {
  if (c.req.method !== 'POST') {
    return next();
  }

  const limiter = getRateLimiterForTier(c.env, c.get('apiKeyTier') ?? 'basic');
  const { success } = await limiter.limit({ key: `key:${c.get('apiKeyHash')}` });
  if (!success) {
    c.get('logger').warn('request.error', { category: 'rate_limit', status: 429 });
    return c.json(rateLimitedError(), 429);
  }
  return next();
});

// GET /health - Health check endpoint (no auth required)
app.get('/health', (c) => {
  const now = Date.now();
  return c.json({
    status: 'ok',
    uptimeMs: Math.max(0, now - (firstRequestAt ?? now)),
    timestamp: new Date(now).toISOString(),
  });
});

// /v1/geocode - Geocoding endpoint
app.all('/v1/geocode', async (c) => {
  const logger = c.get('logger');
  if (c.req.method !== 'POST') {
    logger.warn('request.error', {
      category: 'method_not_allowed',
      status: 405,
    });
    return c.json(methodNotAllowedError(['POST']), 405);
  }

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    logger.warn('request.error', {
      category: 'validation',
      status: 400,
      code: 'INVALID_JSON',
    });
    return c.json(invalidJsonError(), 400);
  }

  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    logger.warn('request.error', {
      category: 'validation',
      status: 400,
      code: 'INVALID_REQUEST',
    });
    return c.json(
      invalidRequestError('Request body must be a JSON object'),
      400
    );
  }

  const text = (body as Record<string, unknown>).text;

  if (text === undefined) {
    logger.warn('request.error', {
      category: 'validation',
      status: 400,
      code: 'MISSING_TEXT',
    });
    return c.json(missingTextError(), 400);
  }

  if (typeof text !== 'string') {
    logger.warn('request.error', {
      category: 'validation',
      status: 400,
      code: 'INVALID_REQUEST',
    });
    return c.json(invalidRequestError('Field "text" must be a string'), 400);
  }

  if (text.trim().length === 0) {
    logger.warn('request.error', {
      category: 'validation',
      status: 400,
      code: 'TEXT_EMPTY',
    });
    return c.json(emptyTextError(), 400);
  }

  if (text.length > MAX_TEXT_LENGTH) {
    logger.warn('request.error', {
      category: 'validation',
      status: 400,
      code: 'TEXT_TOO_LONG',
    });
    return c.json(textTooLongError(MAX_TEXT_LENGTH), 400);
  }

  try {
    const response = await resolveGeocode(text, {
      kv: c.env.GEO_KV,
      db: c.env.DB,
      geonamesUsername: c.env.GEONAMES_USERNAME,
      reserveCall: () => reserveGeoNamesCall(
        c.env.DB,
        c.env.GEONAMES_DAILY_LIMIT,
        c.env.GEONAMES_HOURLY_LIMIT
      ),
      logger,
      requestId: c.get('requestId'),
      logHitEvents: c.env.LOG_GEOCODE_HITS === 'true',
    });
    return c.json(response, 200);
  } catch (error) {
    if (error instanceof ProviderLimitError) {
      const seconds = error.retryAfter;
      c.header('Retry-After', String(seconds));
      return c.json(rateLimitedError(seconds), 429);
    }
    if (error instanceof ProviderTimeoutError) {
      return c.json(providerTimeoutError(error.provider), 502);
    }
    if (error instanceof ProviderFetchError) {
      return c.json(providerError(error.provider), 502);
    }
    logger.error('request.error', {
      category: 'internal',
      status: 500,
      errorType: error instanceof Error ? error.name : 'UnknownError',
    });
    return c.json(internalError(), 500);
  }
});

// 404 handler for unmatched routes
app.notFound((c) => {
  c.get('logger').warn('request.error', {
    category: 'not_found',
    status: 404,
  });
  return c.json(invalidRequestError(`Route not found: ${c.req.method} ${c.req.path}`), 404);
});

export default {
  fetch: app.fetch,
  async scheduled(_event: ScheduledController, env: Env) {
    await pruneEvents(env.DB);
  },
};
