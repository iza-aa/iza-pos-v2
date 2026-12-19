/*
 * The tests run this file straight on Node, so the module used at runtime is
 * imported with its .ts extension. Types are erased and need none.
 */
import {
  clientAddressBucket,
  checkRequestRateLimit,
  createRateLimitStore,
  type RateLimitPolicy,
  type RateLimitStore,
} from "../security/requestRateLimit.ts";

/*
 * What the public customer account routes decide before they read the body,
 * and what they answer. It is kept free of the framework so the tests can run
 * it straight on Node.
 */

/*
 * One brake for the public routes that look a customer up by a phone number
 * or an email address the request itself supplies: /api/customer/login,
 * /api/customer/register, /api/customer/forgot-password and the routes under
 * /api/customer/auth. Each of them answers differently for an identifier that
 * is registered and one that is not, so a script walking through identifiers
 * must not get many answers.
 *
 * The brake counts per address, so everyone on one network shares it: one
 * sign-in costs two requests and a returning customer whose token ran out
 * costs one, which is why thirty fit in a minute rather than ten. It also
 * counts per server process. These routes share one store wherever they run
 * in one process; a deployment that ships them as separate functions gives
 * each of those a store of its own, and the limit then holds per function.
 */
export const CUSTOMER_AUTH_RATE_POLICY: RateLimitPolicy = { limit: 30, windowMs: 60_000 };

const MESSAGE = "Too many requests from this network. Please try again in a minute.";

/** The answer to a request that is turned away. */
export type CustomerAuthRefusal = {
  status: number;
  body: Record<string, unknown>;
  /** How long the customer is told to wait. */
  headers: Record<string, string>;
};

export type CustomerAuthAdmission = { ok: true } | { ok: false; refusal: CustomerAuthRefusal };

type GlobalWithCustomerAuthRateLimit = typeof globalThis & {
  customerAuthRateLimitStore?: RateLimitStore;
};

/*
 * The one store behind the brake, kept on globalThis. Each route carries its
 * own copy of this module in the build. The webpack build shares one instance
 * between them, but a hot reload that evaluates the module again would start
 * a module-level store over, and no other bundler or runtime promises to
 * share the copies.
 */
export function getCustomerAuthRateLimitStore(): RateLimitStore {
  const globalScope = globalThis as GlobalWithCustomerAuthRateLimit;
  globalScope.customerAuthRateLimitStore ??= createRateLimitStore();

  return globalScope.customerAuthRateLimitStore;
}

/**
 * Decides whether a request to one of these routes goes on. It reads nothing
 * of the request but the headers that name its address, so a turned-away
 * request costs no database query.
 */
export function admitCustomerAuthRequest(
  request: Request,
  options: { store?: RateLimitStore; now?: number } = {},
): CustomerAuthAdmission {
  // With no address to count for there is no bucket to fill. One shared
  // bucket for every such request would let anyone lock every customer out.
  const clientBucket = clientAddressBucket(request);
  if (!clientBucket) return { ok: true };

  const decision = checkRequestRateLimit(
    options.store ?? getCustomerAuthRateLimitStore(),
    `customer-auth:${clientBucket}`,
    CUSTOMER_AUTH_RATE_POLICY,
    options.now,
  );

  if (decision.ok) return { ok: true };

  return {
    ok: false,
    refusal: {
      status: 429,
      body: { success: false, error: MESSAGE },
      headers: { "Retry-After": String(decision.retryAfterSeconds) },
    },
  };
}
