import assert from "node:assert/strict";
import test from "node:test";

import { assembleQrOrder } from "../lib/orders/qrOrderAssembly.ts";
import type { PricedQrOrderItem, QrOrderItemVariant } from "../lib/orders/qrOrderPricing.ts";
import type { QrOrderRequestValue } from "../lib/orders/qrOrderRequest.ts";
import { defaultFinancialSettings } from "../lib/services/bookkeeping/financialSettings.ts";

const DINE_IN: QrOrderRequestValue = {
  order_number: "QR-1734500000000",
  customer_name: "Budi",
  order_type: "Dine in",
  fulfillment_method: "table_service",
  notes: "no ice",
  table_token: "qr_9c4b6f2af7424cae8ce44c6a3554c81d",
  table_session_id: "5b0d8f2e-6b1f-4a3e-9c2d-7f1e0d9c8b7a",
  customer_token: null,
  items: [
    { product_id: "p-coffee", quantity: 2, variants: null },
    { product_id: "p-latte", quantity: 1, variants: [{ optionId: "o-large" }] },
  ],
  expected_total: null,
};

const LARGE: QrOrderItemVariant = {
  variantGroupId: "g-size",
  variantGroupName: "Size",
  optionId: "o-large",
  optionName: "Large",
  priceModifier: 0,
};

const PRICED: PricedQrOrderItem[] = [
  {
    product_id: "p-coffee",
    product_name: "Coffee",
    quantity: 2,
    base_price: 25000,
    total_price: 50000,
    variants: null,
  },
  {
    product_id: "p-latte",
    product_name: "Latte",
    quantity: 1,
    base_price: 23000,
    total_price: 23000,
    variants: [LARGE],
  },
];

const SETTINGS = {
  ...defaultFinancialSettings,
  taxEnabled: true,
  taxRate: 10,
  serviceChargeEnabled: true,
  serviceChargeRate: 5,
};

const TABLE = { id: "t-1", table_number: "A4" };

test("builds the order from priced lines, the verified table and the verified customer", () => {
  const result = assembleQrOrder({
    request: DINE_IN,
    pricedItems: PRICED,
    settings: SETTINGS,
    table: TABLE,
    pickupCode: null,
    customerId: "cust-1",
    kitchenStatusByProduct: new Map([["p-latte", "not_required"]]),
  });

  assert.deepEqual(result.order, {
    order_number: "QR-1734500000000",
    customer_name: "Budi",
    customer_id: "cust-1",
    table_number: "A4",
    table_id: null,
    table_session_id: "5b0d8f2e-6b1f-4a3e-9c2d-7f1e0d9c8b7a",
    order_source: "qr",
    order_type: "Dine in",
    fulfillment_method: "table_service",
    pickup_code: null,
    status: "new",
    subtotal: 73000,
    tax: 7300,
    discount: 0,
    total: 83950,
    payment_method: "QRIS",
    payment_status: "paid",
    notes: "no ice",
  });
  assert.deepEqual(result.items, [
    {
      product_id: "p-coffee",
      product_name: "Coffee",
      quantity: 2,
      base_price: 25000,
      variants: null,
      total_price: 50000,
      kitchen_status: "pending",
    },
    {
      product_id: "p-latte",
      product_name: "Latte",
      quantity: 1,
      base_price: 23000,
      variants: [LARGE],
      total_price: 23000,
      kitchen_status: "not_required",
    },
  ]);
  // With the service charge, which the order row does not keep.
  assert.deepEqual(result.totals, { subtotal: 73000, serviceCharge: 3650, tax: 7300, total: 83950 });
});

test("the customer id comes only from the verified token, never from the request", () => {
  const unverified = assembleQrOrder({
    request: { ...DINE_IN, customer_token: "a-token-nobody-verified" },
    pricedItems: PRICED,
    settings: defaultFinancialSettings,
    table: TABLE,
    pickupCode: null,
    customerId: null,
    kitchenStatusByProduct: new Map(),
  });

  assert.equal(unverified.order.customer_id, null);
});

test("a takeaway order carries the pickup code it was given and no table", () => {
  const result = assembleQrOrder({
    request: {
      ...DINE_IN,
      order_number: "TA-1734500000000",
      order_type: "Take Away",
      fulfillment_method: "counter_pickup",
      table_token: null,
      table_session_id: null,
    },
    pricedItems: PRICED,
    settings: SETTINGS,
    table: null,
    pickupCode: "TA-450000123",
    customerId: null,
    kitchenStatusByProduct: new Map(),
  });

  assert.equal(result.order.table_number, null);
  assert.equal(result.order.table_session_id, null);
  assert.equal(result.order.pickup_code, "TA-450000123");
  // Counter pickup never adds the service charge.
  assert.equal(result.order.total, 73000 + 7300);
});

test("refuses a dine-in order that has no verified table", () => {
  assert.throws(
    () =>
      assembleQrOrder({
        request: DINE_IN,
        pricedItems: PRICED,
        settings: defaultFinancialSettings,
        table: null,
    pickupCode: null,
        customerId: null,
        kitchenStatusByProduct: new Map(),
      }),
    /verified table/i,
  );
});
