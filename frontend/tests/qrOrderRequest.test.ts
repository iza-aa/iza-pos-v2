import assert from "node:assert/strict";
import test from "node:test";

import { parseQrOrderRequest } from "../lib/orders/qrOrderRequest.ts";

const TABLE_TOKEN = "qr_9c4b6f2af7424cae8ce44c6a3554c81d";
const SESSION_ID = "5b0d8f2e-6b1f-4a3e-9c2d-7f1e0d9c8b7a";

function dineInOrder(overrides: Record<string, unknown> = {}) {
  return {
    order: {
      order_number: "QR-1734600000000",
      customer_name: "Budi",
      order_type: "Dine in",
      fulfillment_method: "table_service",
      pickup_code: null,
      notes: "less sugar",
      table_session_id: SESSION_ID,
      table_token: TABLE_TOKEN,
      // Sent by older pages; the server must not rely on any of these.
      customer_id: "someone-else",
      table_number: "99",
      subtotal: 1,
      tax: 0,
      total: 1,
      payment_status: "paid",
    },
    items: [{ product_id: "p-coffee", quantity: 1, base_price: 1, variants: null }],
    ...overrides,
  };
}

test("accepts a dine-in order and keeps only the fields the server uses", () => {
  const result = parseQrOrderRequest(dineInOrder());

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.value, {
    order_number: "QR-1734600000000",
    customer_name: "Budi",
    order_type: "Dine in",
    fulfillment_method: "table_service",
    notes: "less sugar",
    table_token: TABLE_TOKEN,
    table_session_id: SESSION_ID,
    customer_token: null,
    items: [{ product_id: "p-coffee", quantity: 1, variants: null }],
  });
});

test("rejects a dine-in order that carries no table QR token", () => {
  const order = dineInOrder().order as Record<string, unknown>;
  delete order.table_token;

  const result = parseQrOrderRequest({ ...dineInOrder(), order });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.status, 422);
  assert.match(result.error, /scan the table QR code/i);
});

test("rejects a dine-in order without a table session", () => {
  const order = { ...dineInOrder().order, table_session_id: "not-a-session" };

  const result = parseQrOrderRequest({ ...dineInOrder(), order });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.status, 422);
});

test("accepts a takeaway order without table fields and drops the pickup code it sends", () => {
  const result = parseQrOrderRequest({
    order: {
      order_number: "TA-1734600000000",
      customer_name: "Budi",
      order_type: "Take Away",
      fulfillment_method: "counter_pickup",
      pickup_code: "TA-460000123",
      notes: null,
    },
    items: [{ product_id: "p-coffee", quantity: 1, base_price: 25000, variants: null }],
    customer_token: "a.b.c",
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.table_token, null);
  assert.equal(result.value.table_session_id, null);
  // The server makes the pickup code, so whatever the browser sends is not kept.
  assert.equal("pickup_code" in result.value, false);
  assert.equal(result.value.customer_token, "a.b.c");
});

test("reads notes that are only spaces as no notes", () => {
  const result = parseQrOrderRequest({
    order: {
      order_number: "TA-1734600000000",
      customer_name: "Budi",
      order_type: "Take Away",
      fulfillment_method: "counter_pickup",
      notes: "   ",
    },
    items: [{ product_id: "p-coffee", quantity: 1 }],
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.notes, null);
});

test("rejects an order number whose prefix does not match the order type", () => {
  const result = parseQrOrderRequest({
    ...dineInOrder(),
    order: { ...dineInOrder().order, order_number: "TA-1734600000000" },
  });

  assert.equal(result.ok, false);
});

test("rejects an order type and fulfillment method that do not belong together", () => {
  const result = parseQrOrderRequest({
    ...dineInOrder(),
    order: { ...dineInOrder().order, fulfillment_method: "counter_pickup" },
  });

  assert.equal(result.ok, false);
});

test("rejects a malformed order number and keeps nothing of a free-text pickup code", () => {
  const badNumber = parseQrOrderRequest({
    ...dineInOrder(),
    order: { ...dineInOrder().order, order_number: "QR-1'; DROP TABLE orders;--" },
  });
  const freeTextPickup = parseQrOrderRequest({
    order: {
      order_number: "TA-1734600000000",
      customer_name: "Budi",
      order_type: "Take Away",
      fulfillment_method: "counter_pickup",
      pickup_code: "anything",
    },
    items: [{ product_id: "p-coffee", quantity: 1 }],
  });

  assert.equal(badNumber.ok, false);
  assert.equal(freeTextPickup.ok, true);
});

test("rejects an empty order, too many lines and a quantity that is not a positive integer", () => {
  const empty = parseQrOrderRequest({ ...dineInOrder(), items: [] });
  const tooMany = parseQrOrderRequest({
    ...dineInOrder(),
    items: Array.from({ length: 31 }, (_, index) => ({ product_id: `p-${index}`, quantity: 1 })),
  });
  const fractional = parseQrOrderRequest({
    ...dineInOrder(),
    items: [{ product_id: "p-coffee", quantity: 1.5 }],
  });
  const tooManyOfOne = parseQrOrderRequest({
    ...dineInOrder(),
    items: [{ product_id: "p-coffee", quantity: 51 }],
  });

  assert.equal(empty.ok, false);
  assert.equal(tooMany.ok, false);
  assert.equal(fractional.ok, false);
  assert.equal(tooManyOfOne.ok, false);
});

test("rejects a body that is not an order", () => {
  assert.equal(parseQrOrderRequest(null).ok, false);
  assert.equal(parseQrOrderRequest("order").ok, false);
  assert.equal(parseQrOrderRequest({ order: dineInOrder().order }).ok, false);
});

test("rejects a line that carries more options than a product can have", () => {
  const variants = Array.from({ length: 21 }, (_, index) => ({ optionId: `o-${index}` }));
  const items = [{ product_id: "p-latte", quantity: 1, variants }];

  assert.equal(parseQrOrderRequest(dineInOrder({ items })).ok, false);
});
