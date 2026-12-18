import assert from "node:assert/strict";
import test from "node:test";

import { PICKUP_CODE_PATTERN } from "../lib/orders/pickupCode.ts";
import type {
  QrOrderItemInsert,
  QrOrderInsert,
} from "../lib/orders/qrOrderAssembly.ts";
import {
  placeQrOrder,
  QrOrderRejection,
  SESSION_ORDER_LIMIT,
  type QrOrderStore,
} from "../lib/orders/qrOrderService.ts";
import type { QrOrderPricingCatalog } from "../lib/orders/qrOrderPricing.ts";
import type { QrOrderRequestValue } from "../lib/orders/qrOrderRequest.ts";
import { defaultFinancialSettings } from "../lib/services/bookkeeping/financialSettings.ts";

const SESSION_ID = "5b0d8f2e-6b1f-4a3e-9c2d-7f1e0d9c8b7a";
const TABLE_ID = "t-1";
const NOW = new Date("2026-12-19T10:00:00Z");
const WINDOW_START = new Date(NOW.getTime() - SESSION_ORDER_LIMIT.windowMs).toISOString();

const DINE_IN: QrOrderRequestValue = {
  order_number: "QR-1734500000000",
  customer_name: "Budi",
  order_type: "Dine in",
  fulfillment_method: "table_service",
  notes: null,
  table_token: "qr_9c4b6f2af7424cae8ce44c6a3554c81d",
  table_session_id: SESSION_ID,
  customer_token: "signed-token",
  items: [{ product_id: "p-coffee", quantity: 2, variants: null }],
};

const TAKE_AWAY: QrOrderRequestValue = {
  ...DINE_IN,
  order_number: "TA-1734500000000",
  order_type: "Take Away",
  fulfillment_method: "counter_pickup",
  customer_token: null,
  table_token: null,
  table_session_id: null,
};

const CATALOG: QrOrderPricingCatalog = {
  products: [
    { id: "p-coffee", name: "Coffee", price: 25000, available: true, has_variants: false },
  ],
  variantOptions: [],
  variantGroups: [],
  productVariantGroups: [],
  bundles: [],
  bundleItems: [],
  today: "2026-12-19",
};

const SETTINGS = { ...defaultFinancialSettings, taxEnabled: true, taxRate: 10 };

/** The one line of the orders above, as pricing writes it and as it is saved. */
const COFFEE_LINE = {
  product_id: "p-coffee",
  product_name: "Coffee",
  quantity: 2,
  base_price: 25000,
  total_price: 50000,
  variants: null,
};

type SessionOrder = { sessionId: string; orderId: string; total: number };

type Recorded = {
  calls: string[];
  createdOrder?: QrOrderInsert;
  insertedItems?: QrOrderItemInsert[];
  sessionOrders?: SessionOrder[];
};

function createStore(
  overrides: Partial<QrOrderStore> = {},
): { store: QrOrderStore; recorded: Recorded } {
  const recorded: Recorded = { calls: [] };

  const store: QrOrderStore = {
    async findTableByQrToken(tableToken) {
      recorded.calls.push(`findTableByQrToken ${tableToken}`);
      return { id: TABLE_ID, table_number: "A4", is_active: true };
    },
    async findTableSession(sessionId) {
      recorded.calls.push(`findTableSession ${sessionId}`);
      return { id: sessionId, table_id: TABLE_ID, ended_at: null };
    },
    async countTableOrdersSince(tableId, since) {
      recorded.calls.push(`countTableOrdersSince ${tableId} ${since}`);
      return 0;
    },
    async loadCatalog(includeBundles, today) {
      recorded.calls.push(`loadCatalog ${includeBundles} ${today}`);
      return { catalog: CATALOG, kitchenStatusByProduct: new Map([["p-coffee", "pending"]]) };
    },
    async loadFinancialSettings() {
      return SETTINGS;
    },
    async findByOrderNumber(orderNumber) {
      recorded.calls.push(`findByOrderNumber ${orderNumber}`);
      return null;
    },
    async findOrderItems(orderId) {
      recorded.calls.push(`findOrderItems ${orderId}`);
      return [];
    },
    async createOrder(order) {
      recorded.calls.push("createOrder");
      recorded.createdOrder = order;
      return { id: "o-1", order_number: order.order_number, pickup_code: order.pickup_code };
    },
    async insertItems(_orderId, items) {
      recorded.calls.push("insertItems");
      recorded.insertedItems = items;
    },
    async deleteOrder() {
      recorded.calls.push("deleteOrder");
    },
    async addSessionOrder(sessionId, orderId, total) {
      recorded.calls.push(`addSessionOrder ${sessionId} ${orderId} ${total}`);
      recorded.sessionOrders = [...(recorded.sessionOrders ?? []), { sessionId, orderId, total }];
    },
    ...overrides,
  };

  return { store, recorded };
}

const withFixedPickupCode = { generatePickupCode: () => "TA-450000123" };

const asVerifiedCustomer = {
  ...withFixedPickupCode,
  verifyCustomerToken: async () => "cust-1",
  now: NOW,
};
const asGuest = { ...withFixedPickupCode, verifyCustomerToken: async () => null, now: NOW };

const isRejection = (status: number) => (error: unknown) =>
  error instanceof QrOrderRejection && error.status === status;

test("writes a dine-in order with server prices, the resolved table and the verified customer", async () => {
  const { store, recorded } = createStore();

  const order = await placeQrOrder(store, DINE_IN, asVerifiedCustomer);

  assert.equal(order.id, "o-1");
  assert.deepEqual(recorded.calls, [
    `findTableByQrToken ${DINE_IN.table_token}`,
    `findTableSession ${SESSION_ID}`,
    "loadCatalog false 2026-12-19",
    "findByOrderNumber QR-1734500000000",
    `countTableOrdersSince ${TABLE_ID} ${WINDOW_START}`,
    "createOrder",
    "insertItems",
    `addSessionOrder ${SESSION_ID} o-1 55000`,
  ]);
  assert.equal(recorded.createdOrder?.customer_id, "cust-1");
  assert.equal(recorded.createdOrder?.table_number, "A4");
  assert.equal(recorded.createdOrder?.table_session_id, SESSION_ID);
  assert.equal(recorded.createdOrder?.pickup_code, null);
  assert.equal(recorded.createdOrder?.subtotal, 50000);
  assert.equal(recorded.createdOrder?.tax, 5000);
  assert.equal(recorded.createdOrder?.total, 55000);
  assert.equal(recorded.createdOrder?.payment_status, "paid");
  assert.deepEqual(
    recorded.insertedItems?.map((item) => [item.product_id, item.total_price, item.kitchen_status]),
    [["p-coffee", 50000, "pending"]],
  );
});

test("stops a dine-in order whose QR token matches no table, before anything is written", async () => {
  const { store, recorded } = createStore({
    async findTableByQrToken() {
      return null;
    },
  });

  await assert.rejects(placeQrOrder(store, DINE_IN, asVerifiedCustomer), isRejection(409));
  assert.equal(recorded.createdOrder, undefined);
});

test("stops a dine-in order whose session ended or belongs to another table", async () => {
  const ended = createStore({
    async findTableSession() {
      return { id: SESSION_ID, table_id: TABLE_ID, ended_at: "2026-12-19T00:00:00Z" };
    },
  });
  const otherTable = createStore({
    async findTableSession() {
      return { id: SESSION_ID, table_id: "t-9", ended_at: null };
    },
  });

  for (const { store, recorded } of [ended, otherTable]) {
    await assert.rejects(placeQrOrder(store, DINE_IN, asVerifiedCustomer), isRejection(409));
    assert.equal(recorded.createdOrder, undefined);
  }
});

test("counts the orders of the whole table, so a new session on the same table does not reset the limit", async () => {
  const { store, recorded } = createStore({
    async countTableOrdersSince(tableId, since) {
      recorded.calls.push(`countTableOrdersSince ${tableId} ${since}`);
      return SESSION_ORDER_LIMIT.maxOrders;
    },
  });

  await assert.rejects(placeQrOrder(store, DINE_IN, asVerifiedCustomer), isRejection(429));

  assert.deepEqual(recorded.calls, [
    `findTableByQrToken ${DINE_IN.table_token}`,
    `findTableSession ${SESSION_ID}`,
    "loadCatalog false 2026-12-19",
    "findByOrderNumber QR-1734500000000",
    `countTableOrdersSince ${TABLE_ID} ${WINDOW_START}`,
  ]);
});

test("still hands back a repeated order when its table is at the limit", async () => {
  const { store, recorded } = createStore({
    async findByOrderNumber() {
      return {
        id: "o-1",
        order_number: DINE_IN.order_number,
        pickup_code: null,
        customer_name: "Budi",
        scope: `session:${SESSION_ID}`,
      };
    },
    async findOrderItems() {
      return [COFFEE_LINE];
    },
    async countTableOrdersSince() {
      recorded.calls.push("countTableOrdersSince");
      return SESSION_ORDER_LIMIT.maxOrders;
    },
  });

  const order = await placeQrOrder(store, DINE_IN, asVerifiedCustomer);

  assert.equal(order.id, "o-1");
  assert.equal(recorded.calls.includes("countTableOrdersSince"), false);
  assert.equal(recorded.createdOrder, undefined);
});

test("never looks up a table, or adds to a session, for a takeaway order", async () => {
  const { store, recorded } = createStore();

  await placeQrOrder(store, TAKE_AWAY, asGuest);

  assert.equal(
    recorded.calls.some((call) => /^(findTableByQrToken|countTableOrdersSince|addSessionOrder)/.test(call)),
    false,
  );
  assert.equal(recorded.createdOrder?.table_number, null);
});

test("a takeaway order gets the pickup code the server made", async () => {
  const { store, recorded } = createStore();

  await placeQrOrder(store, TAKE_AWAY, asGuest);

  assert.equal(recorded.createdOrder?.pickup_code, "TA-450000123");
});

test("makes a pickup code of its own when the caller brings none", async () => {
  const { store, recorded } = createStore();

  await placeQrOrder(store, TAKE_AWAY, { verifyCustomerToken: async () => null, now: NOW });

  assert.match(recorded.createdOrder?.pickup_code ?? "", PICKUP_CODE_PATTERN);
});

test("hands back a guest's takeaway order that is sent again instead of saving it twice", async () => {
  const { store, recorded } = createStore({
    async findByOrderNumber() {
      return {
        id: "o-1",
        order_number: TAKE_AWAY.order_number,
        pickup_code: "TA-450000123",
        customer_name: "Budi",
        scope: null,
      };
    },
    async findOrderItems() {
      return [COFFEE_LINE];
    },
  });

  const order = await placeQrOrder(store, TAKE_AWAY, asGuest);

  assert.equal(order.id, "o-1");
  assert.equal(order.pickup_code, "TA-450000123");
  assert.equal(recorded.createdOrder, undefined);
});

test("keeps the order as a guest when the customer token does not verify", async () => {
  const { store, recorded } = createStore();

  await placeQrOrder(store, DINE_IN, asGuest);

  assert.equal(recorded.createdOrder?.customer_id, null);
});

test("stops the order when an item cannot be priced, before anything is written", async () => {
  const { store, recorded } = createStore();

  await assert.rejects(
    placeQrOrder(
      store,
      { ...DINE_IN, items: [{ product_id: "p-ghost", quantity: 1, variants: null }] },
      asVerifiedCustomer,
    ),
    isRejection(422),
  );
  assert.equal(recorded.createdOrder, undefined);
});

test("still returns the saved order when the table session total cannot be updated", async () => {
  const { store, recorded } = createStore({
    async addSessionOrder() {
      throw new Error("table session was closed");
    },
  });
  const warnings: unknown[][] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args);
  };

  let order;
  try {
    order = await placeQrOrder(store, DINE_IN, asVerifiedCustomer);
  } finally {
    console.warn = originalWarn;
  }

  assert.equal(order.id, "o-1");
  assert.equal(warnings.length, 1);
  assert.equal(recorded.calls[recorded.calls.length - 1], "insertItems");
});
