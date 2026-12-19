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

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function ipv4Bucket(text: string): string | null {
  const match = IPV4.exec(text);

  if (!match) return null;
  const octets = match.slice(1).map(Number);
  if (octets.some((octet) => octet > 255)) return null;

  return octets.join(".");
}

/**
 * The rate-limit bucket of one address, or null when the text is not an
 * address. IPv6 addresses share a bucket per /64: one client owns a whole /64,
 * so counting addresses separately would let it start a fresh bucket for every
 * request.
 */
function addressBucket(text: string): string | null {
  let value = text;

  // An IPv6 address may end in an IPv4 address. That part is written as the
  // two groups it stands for, so that one address reads the same however it is
  // spelled.
  const embedded = /^(.*:)((?:\d{1,3}\.){3}\d{1,3})$/i.exec(value);
  if (embedded) {
    const ipv4 = ipv4Bucket(embedded[2]);
    if (!ipv4) return null;

    const [a, b, c, d] = ipv4.split(".").map(Number);
    value = `${embedded[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }

  if (!value.includes(":")) return ipv4Bucket(value);

  const halves = value.toLowerCase().split("::");
  if (halves.length > 2) return null;

  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const gap = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (gap < 0) return null;

  const groups = halves.length === 2 ? [...head, ...Array(gap).fill("0"), ...tail] : head;
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return null;

  // The IPv4-mapped form carries an IPv4 client, which then shares that client's bucket.
  if (groups.slice(0, 5).every((group) => group === "0") && groups[5] === "ffff") {
    const [high, low] = [parseInt(groups[6], 16), parseInt(groups[7], 16)];
    return [high >> 8, high & 255, low >> 8, low & 255].join(".");
  }

  return `${groups.slice(0, 4).join(":")}::/64`;
}

/**
 * The rate-limit bucket of the client the platform in front of the app
 * reports, or null when it reports none that is an address. Only an address
 * names a client: text would let a caller pick or dodge a bucket by sending
 * it. The bucket is not the address as written: an IPv6 address counts per
 * /64 and an IPv4-mapped one as the IPv4 address it carries, so one client
 * lands in one bucket however its address is spelled.
 */
export function clientAddressBucket(request: Request): string | null {
  // The platform sets x-real-ip to the address that connected to it, whatever
  // the client wrote into the forwarding header.
  const realIp = addressBucket(request.headers.get("x-real-ip")?.trim() ?? "");
  if (realIp) return realIp;

  // Without it, the last non-empty forwarding entry is the one the nearest
  // forwarder added; every entry before it is the client's own word. A last
  // entry that is not an address leaves the client unnamed: skipping past it
  // would hand the bucket to text the client wrote.
  const entries = (request.headers.get("x-forwarded-for") ?? "").split(",");
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index].trim();
    if (!entry) continue;
    return addressBucket(entry);
  }

  return null;
}
