const { getClient } = require('../services/redisService');

/**
 * Custom Rate Limiter — Sliding Window Algorithm
 * 
 * Uses Redis sorted sets:
 *   Key:   ratelimit:{type}:{identifier}
 *   Score: timestamp (ms)
 *   Value: unique event ID
 * 
 * On each request:
 *   1. Remove entries older than windowMs
 *   2. Count remaining entries
 *   3. If count >= maxRequests → reject
 *   4. Else → add new entry, set TTL
 * 
 * This gives smooth rate limiting with no burst cliff.
 */

const RATE_LIMIT_WINDOW_MS = parseInt(process.env.RATE_LIMIT_WINDOW_MS || '1000');
const RATE_LIMIT_MAX_EVENTS = parseInt(process.env.RATE_LIMIT_MAX_EVENTS || '5');

/**
 * Core sliding window check using a Lua script for atomicity.
 * @param {string} identifier - e.g. "ip:192.168.1.1" or "user:abc123"
 * @param {number} windowMs - time window in milliseconds
 * @param {number} maxRequests - max allowed requests in window
 * @returns {{ allowed: boolean, count: number, remaining: number, retryAfter: number }}
 */
async function slidingWindowCheck(identifier, windowMs = RATE_LIMIT_WINDOW_MS, maxRequests = RATE_LIMIT_MAX_EVENTS) {
  const redis = getClient();
  const key = `ratelimit:${identifier}`;
  const now = Date.now();
  const windowStart = now - windowMs;
  const eventId = `${now}-${Math.random().toString(36).slice(2, 8)}`;

  // Atomic Lua script: removes old, counts, conditionally adds
  const luaScript = `
    local key = KEYS[1]
    local now = tonumber(ARGV[1])
    local windowStart = tonumber(ARGV[2])
    local maxRequests = tonumber(ARGV[3])
    local eventId = ARGV[4]
    local windowMs = tonumber(ARGV[5])

    -- Remove expired entries
    redis.call('ZREMRANGEBYSCORE', key, '-inf', windowStart)

    -- Count current entries
    local count = redis.call('ZCARD', key)

    if count >= maxRequests then
      -- Get oldest entry to compute retryAfter
      local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
      local oldestTs = oldest[2] and tonumber(oldest[2]) or now
      local retryAfter = (oldestTs + windowMs) - now
      return {0, count, retryAfter}
    end

    -- Add new entry
    redis.call('ZADD', key, now, eventId)
    redis.call('PEXPIRE', key, windowMs * 2)

    return {1, count + 1, 0}
  `;

  const result = await redis.eval(
    luaScript, 1, key,
    now, windowStart, maxRequests, eventId, windowMs
  );

  const allowed = result[0] === 1;
  const count = result[1];
  const retryAfterMs = result[2];

  return {
    allowed,
    count,
    remaining: Math.max(0, maxRequests - count),
    retryAfter: Math.ceil(retryAfterMs / 1000),
    limit: maxRequests,
    window: windowMs,
  };
}

/**
 * Build a composite identifier from multiple signals.
 * Priority: userId > socketId > IP
 */
function buildIdentifier(req) {
  const ip = req.headers['x-forwarded-for']?.split(',')[0].trim()
    || req.socket?.remoteAddress
    || 'unknown';

  const userId = req.user?.id;
  if (userId) return `user:${userId}`;
  return `ip:${ip}`;
}

/**
 * Express HTTP middleware.
 */
async function httpRateLimiter(req, res, next) {
  // Skip rate limiting for read-only GET endpoints
  if (req.method === 'GET') return next();

  let redis;
  try {
    redis = getClient();
  } catch {
    // Redis unavailable — fail open (allow request)
    return next();
  }

  const identifier = buildIdentifier(req);

  try {
    const result = await slidingWindowCheck(identifier, RATE_LIMIT_WINDOW_MS, RATE_LIMIT_MAX_EVENTS);

    // Set rate limit headers
    res.set({
      'X-RateLimit-Limit': result.limit,
      'X-RateLimit-Remaining': result.remaining,
      'X-RateLimit-Window': result.window,
    });

    if (!result.allowed) {
      res.set('Retry-After', result.retryAfter);
      return res.status(429).json({
        error: 'Rate limit exceeded',
        message: `Too many requests. Slow down! Retry after ${result.retryAfter}s.`,
        retryAfter: result.retryAfter,
        limit: result.limit,
        window: `${result.window}ms`,
      });
    }

    next();
  } catch (err) {
    console.error('[RateLimiter] Error:', err.message);
    next(); // Fail open
  }
}

/**
 * WebSocket rate limiter.
 * Returns { allowed, retryAfter } — caller decides how to handle.
 * 
 * Uses tighter limits for WebSocket events (more sensitive to spam).
 */
async function wsRateLimiter(identifier, windowMs, maxRequests) {
  try {
    return await slidingWindowCheck(identifier, windowMs, maxRequests);
  } catch (err) {
    console.error('[WS RateLimiter] Error:', err.message);
    return { allowed: true, remaining: maxRequests, retryAfter: 0 }; // Fail open
  }
}

/**
 * Build WebSocket rate limit identifier from socket metadata.
 */
function buildWsIdentifier(socketMeta) {
  const { userId, socketId, ip } = socketMeta;
  if (userId) return `user:${userId}`;
  if (socketId) return `socket:${socketId}`;
  return `ip:${ip || 'unknown'}`;
}

module.exports = {
  httpRateLimiter,
  wsRateLimiter,
  buildWsIdentifier,
  slidingWindowCheck,
  RATE_LIMIT_WINDOW_MS,
  RATE_LIMIT_MAX_EVENTS,
};
