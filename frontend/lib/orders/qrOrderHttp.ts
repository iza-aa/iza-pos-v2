/*
 * The tests run this file straight on Node, so modules used at runtime are
 * imported with their .ts extension. Types are erased and need none.
 */
import { parseQrOrderRequest, type QrOrderRequestValue } from "./qrOrderRequest.ts";
import { QrOrderRejection, type PlacedQrOrder } from "./qrOrderService.ts";
import { readJsonBody } from "../security/requestBody.ts";
import {
  clientAddressBucket,
  checkRequestRateLimit,
  type RateLimitPolicy,
  type RateLimitStore,
} from "../security/requestRateLimit.ts";

/*
 * What the QR order route decides before an order is placed, and what it
 * answers. It is kept free of the framework so the tests can run it straight
 * on Node.
 */

/*
 * Two brakes per address, so that junk cannot lock a customer out and a flood
 * cannot reach the database. The wide one counts every request and runs
 * before the body is read; the narrow one counts only requests that are a
 * well-formed order, which are the ones that get as far as the database.
 */
export const QR_ORDER_FLOOD_POLICY: RateLimitPolicy = { limit: 300, windowMs: 60_000 };
export const QR_ORDER_PLACEMENT_POLICY: RateLimitPolicy = { limit: 30, windowMs: 60_000 };
export const QR_ORDER_MAX_BODY_BYTES = 64 * 1024;

const FLOOD_MESSAGE = "Too many requests. Please try again shortly.";
const ORDERS_MESSAGE = "Too many orders too quickly. Please try again shortly.";

/** The answer to a request that does not go on to place an order. */
export type QrOrderRefusal = {
  status: number;
  body: Record<string, unknown>;
  /** How long the customer is told to wait, when they are told. */
  headers?: Record<string, string>;
};

export type QrOrderAdmission =
  | { ok: true; value: QrOrderRequestValue }
  | { ok: false; refusal: QrOrderRefusal };

const refused = (status: number, error: string, retryAfterSeconds?: number): QrOrderAdmission => ({
  ok: false,
  refusal: {
    status,
    body: { success: false, error },
    ...(retryAfterSeconds === undefined ? {} : { headers: { "Retry-After": String(retryAfterSeconds) } }),
  },
});

/**
 * Decides whether a request goes on to place an order. Each step costs no
 * more than the last, so a request is turned away as early as it can be:
 * first by where it claims to come from, then by how many requests its
 * address has made, and only then by what it says.
 */
export async function admitQrOrderRequest(
  request: Request,
  options: { store: RateLimitStore; now?: number },
): Promise<QrOrderAdmission> {
  const origin = request.headers.get("origin");
  if (origin && origin !== new URL(request.url).origin) {
    return refused(403, "Cross-site request rejected.");
  }

  // With no address to count for there is no bucket to fill. One shared
  // bucket for every such request would let anyone lock every customer out.
  const clientBucket = clientAddressBucket(request);

  if (clientBucket) {
    const flood = checkRequestRateLimit(
      options.store,
      `flood:${clientBucket}`,
      QR_ORDER_FLOOD_POLICY,
      options.now,
    );
    if (!flood.ok) return refused(429, FLOOD_MESSAGE, flood.retryAfterSeconds);
  }

  const body = await readJsonBody(request, QR_ORDER_MAX_BODY_BYTES);
  if (!body.ok) {
    return body.reason === "too_large"
      ? refused(413, "Order is too large to process.")
      : refused(400, "Invalid QR order data.");
  }

  const parsed = parseQrOrderRequest(body.body);
  if (!parsed.ok) return refused(parsed.status, parsed.error);

  // Only a request that is an order counts against the order limit, so a
  // mistyped or stale page does not use it up. Malformed requests cost no
  // more than the flood brake above already bounds.
  if (clientBucket) {
    const orders = checkRequestRateLimit(
      options.store,
      `order:${clientBucket}`,
      QR_ORDER_PLACEMENT_POLICY,
      options.now,
    );
    if (!orders.ok) return refused(429, ORDERS_MESSAGE, orders.retryAfterSeconds);
  }

  return { ok: true, value: parsed.value };
}

/** The answer for an order that was saved. An order that was sent again is only identified, so it comes without totals. */
export function placedOrderBody(placed: PlacedQrOrder): Record<string, unknown> {
  const { totals, ...order } = placed;
  return { success: true, order: { ...order, ...totals } };
}

/** The answer for an order the flow refused. What the page does not act on is left out. */
export function rejectionBody(rejection: QrOrderRejection): Record<string, unknown> {
  const body: Record<string, unknown> = { success: false, error: rejection.message };
  if (rejection.code !== undefined) body.code = rejection.code;
  if (rejection.pricing !== undefined) body.pricing = rejection.pricing;
  return body;
}
