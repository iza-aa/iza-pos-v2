/*
 * Small in-memory rate limiter for public API routes.
 *
 * Each server instance keeps its own counters, so on serverless this is a
 * best-effort brake against bursts, not a global guarantee.
 */

export type RateLimitStore = Map<string, number[]> & { maxKeys: number };

export type RateLimitPolicy = {
  limit: number;
  windowMs: number;
};

export type RateLimitDecision = { ok: true } | { ok: false; retryAfterSeconds: number };

export function createRateLimitStore(options: { maxKeys?: number } = {}): RateLimitStore {
  return Object.assign(new Map<string, number[]>(), { maxKeys: options.maxKeys ?? 5000 });
}

export function checkRequestRateLimit(
  store: RateLimitStore,
  key: string,
  policy: RateLimitPolicy,
  now: number = Date.now(),
): RateLimitDecision {
  const windowStart = now - policy.windowMs;
  const timestamps = (store.get(key) ?? []).filter((time) => time > windowStart);

  if (timestamps.length >= policy.limit) {
    store.delete(key);
    store.set(key, timestamps);

    return {
      ok: false,
      retryAfterSeconds: Math.max(1, Math.ceil((timestamps[0] + policy.windowMs - now) / 1000)),
    };
  }

  timestamps.push(now);

  // Maps keep insertion order: re-inserting the key on every hit makes the
  // first entry the least recently used one, which is what gets evicted.
  store.delete(key);
  while (store.size >= store.maxKeys && store.size > 0) {
    const oldest = store.keys().next();

    if (oldest.done) break;
    store.delete(oldest.value);
  }
  store.set(key, timestamps);

  return { ok: true };
}

/**
 * The address the platform in front of the app reports for the client, or
 * null when it reports none. The last forwarding entry is the one the nearest
 * forwarder added; every entry before it is the client's own word, so the
 * first one would let a client pick a fresh bucket per request.
 */
export function getClientIp(request: Request): string | null {
  const realIp = request.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;

  const forwarded = request.headers.get("x-forwarded-for");
  const nearest = forwarded?.split(",").at(-1)?.trim();

  return nearest || null;
}
