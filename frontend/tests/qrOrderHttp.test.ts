import assert from "node:assert/strict";
import test from "node:test";

import {
  admitQrOrderRequest,
  placedOrderBody,
  QR_ORDER_FLOOD_POLICY,
  QR_ORDER_PLACEMENT_POLICY,
  rejectionBody,
  type QrOrderAdmission,
} from "../lib/orders/qrOrderHttp.ts";
import {
  QrOrderRejection,
  TOTAL_CHANGED_MESSAGE,
  type PlacedQrOrder,
} from "../lib/orders/qrOrderService.ts";
import { createRateLimitStore } from "../lib/security/requestRateLimit.ts";

const ENDPOINT = "https://pos.example.test/api/customer/qr-order";
const CLIENT = { "x-real-ip": "203.0.113.7" };
const NO_ADDRESS: Record<string, string> = {};

const FLOOD_MESSAGE = "Too many requests. Please try again shortly.";
const ORDERS_MESSAGE = "Too many orders too quickly. Please try again shortly.";

const wellFormed = () =>
  JSON.stringify({
    order: {
      order_number: "TA-1734600000000",
      customer_name: "Budi",
      order_type: "Take Away",
      fulfillment_method: "counter_pickup",
      notes: null,
    },
    items: [{ product_id: "p-coffee", quantity: 1 }],
  });

const post = (body: string, headers: Record<string, string> = NO_ADDRESS) =>
  new Request(ENDPOINT, {
    method: "POST",
    body,
    headers: { "content-type": "application/json", ...headers },
  });

const admit = (request: Request, store = createRateLimitStore()) =>
  admitQrOrderRequest(request, { store, now: 0 });

/** The refusal of a request that was not admitted; fails when it was. */
const refusalOf = (result: QrOrderAdmission) => {
  assert.equal(result.ok, false);
  if (result.ok) throw new Error("the request was admitted");
  return result.refusal;
};

test("refuses a request that comes from another site, before anything is read", async () => {
  const crossSite = refusalOf(await admit(post("{}", { origin: "https://someone-else.example" })));

  assert.deepEqual(crossSite, {
    status: 403,
    body: { success: false, error: "Cross-site request rejected." },
  });

  // The page's own origin, or a request that names none, goes on.
  const ownSite = await admit(post(wellFormed(), { origin: "https://pos.example.test" }));
  assert.equal(ownSite.ok, true);
});

test("counts every request against the flood brake before its body is read", async () => {
  const store = createRateLimitStore();

  for (let index = 0; index < QR_ORDER_FLOOD_POLICY.limit; index += 1) {
    await admit(post("{}", CLIENT), store);
  }

  // A stream that holds nothing back hands its body over only to whoever
  // reads it, so a read shows up as one pull.
  let pulls = 0;
  const streaming = new Request(ENDPOINT, {
    method: "POST",
    body: new ReadableStream(
      {
        pull(controller) {
          pulls += 1;
          controller.enqueue(new TextEncoder().encode("{}"));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    ),
    // A stream body is sent while the request is still open; Node asks for this to be said.
    duplex: "half",
    headers: { "content-type": "application/json", ...CLIENT },
  } as RequestInit);

  const refused = refusalOf(await admit(streaming, store));
  await streaming.body?.cancel();

  assert.equal(pulls, 0);
  assert.deepEqual(refused, {
    status: 429,
    body: { success: false, error: FLOOD_MESSAGE },
    headers: { "Retry-After": "60" },
  });

  // Another address has a brake of its own.
  assert.equal(refusalOf(await admit(post("{}", { "x-real-ip": "198.51.100.9" }), store)).status, 400);
});

test("a body that is not JSON, or too large, is refused and costs no order", async () => {
  const store = createRateLimitStore();
  const tooLarge = JSON.stringify({ order: { notes: "x".repeat(70 * 1024) } });

  const notJson = refusalOf(await admit(post("{", CLIENT), store));
  const oversized = refusalOf(await admit(post(tooLarge, CLIENT), store));

  assert.deepEqual(notJson, { status: 400, body: { success: false, error: "Invalid QR order data." } });
  assert.deepEqual(oversized, {
    status: 413,
    body: { success: false, error: "Order is too large to process." },
  });

  for (let index = 0; index < QR_ORDER_PLACEMENT_POLICY.limit; index += 1) {
    assert.equal((await admit(post(wellFormed(), CLIENT), store)).ok, true);
  }

  assert.deepEqual(refusalOf(await admit(post(wellFormed(), CLIENT), store)), {
    status: 429,
    body: { success: false, error: ORDERS_MESSAGE },
    headers: { "Retry-After": "60" },
  });
});

test("a request that is not a well-formed order never uses up an order", async () => {
  const store = createRateLimitStore();

  for (let index = 0; index < QR_ORDER_PLACEMENT_POLICY.limit + 5; index += 1) {
    const refused = refusalOf(await admit(post("{}", CLIENT), store));
    assert.deepEqual(refused, { status: 400, body: { success: false, error: "Invalid QR order data." } });
  }

  for (let index = 0; index < QR_ORDER_PLACEMENT_POLICY.limit; index += 1) {
    assert.equal((await admit(post(wellFormed(), CLIENT), store)).ok, true);
  }

  assert.equal(refusalOf(await admit(post(wellFormed(), CLIENT), store)).body.error, ORDERS_MESSAGE);
});

test("counts nothing when no address is reported", async () => {
  // With no address there is no bucket to fill: one shared bucket for every
  // such request would let anyone lock every customer out.
  const store = createRateLimitStore();

  for (let index = 0; index < QR_ORDER_FLOOD_POLICY.limit + 10; index += 1) {
    const isOrder = index % 2 === 0;
    const result = await admit(post(isOrder ? wellFormed() : "{}"), store);

    // Every well-formed order is admitted, every other request refused as data, never as too many.
    assert.equal(result.ok, isOrder);
    if (!isOrder) assert.equal(refusalOf(result).status, 400);
  }
});

test("the answer carries the totals of a fresh order, and none for one sent again", () => {
  const saved: PlacedQrOrder = {
    id: "o-1",
    order_number: "TA-1734600000000",
    pickup_code: "TA-450000123",
    totals: { subtotal: 50000, tax: 5000, total: 55000 },
  };

  assert.deepEqual(placedOrderBody(saved), {
    success: true,
    order: {
      id: "o-1",
      order_number: "TA-1734600000000",
      pickup_code: "TA-450000123",
      subtotal: 50000,
      tax: 5000,
      total: 55000,
    },
  });

  // An order that was sent again is only identified, so it carries no totals.
  const sentAgain = placedOrderBody({ ...saved, totals: null }).order as Record<string, unknown>;
  assert.deepEqual(sentAgain, { id: "o-1", order_number: "TA-1734600000000", pickup_code: "TA-450000123" });
});

test("the answer of a refusal names it and says what the order costs now", () => {
  const pricing = { items: [], subtotal: 50000, service_charge: 0, tax: 5000, total: 55000 };

  const changed = rejectionBody(
    new QrOrderRejection(TOTAL_CHANGED_MESSAGE, 409, { code: "total_changed", pricing }),
  );
  const unnamed = rejectionBody(new QrOrderRejection("Your table session has expired.", 409));

  assert.deepEqual(changed, {
    success: false,
    error: TOTAL_CHANGED_MESSAGE,
    code: "total_changed",
    pricing,
  });
  // A refusal the page does not act on carries neither a name nor a price.
  assert.deepEqual(unnamed, { success: false, error: "Your table session has expired." });
});
