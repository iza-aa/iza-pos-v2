import assert from "node:assert/strict";
import test from "node:test";

import {
  afterOrderNumberTaken,
  cartWithChangedQuantity,
  cartWithServerPricing,
  qrOrderShownTotals,
  readQrOrderPricing,
  type QrOrderCart,
  type QrOrderCartLine,
} from "../lib/orders/qrOrderCart.ts";

const COFFEE: QrOrderCartLine = { id: "l-1", productId: "p-coffee", name: "Coffee", price: 25000, quantity: 1, image: "" };
const TEA: QrOrderCartLine = { id: "l-2", productId: "p-tea", name: "Tea", price: 20000, quantity: 2, image: "" };

/** What the page works out on its own, from the prices the menu stored. */
const OWN_TOTALS = { subtotal: 65000, serviceCharge: 0, tax: 6500, total: 71500 };

/** What the server says the same order costs now, its lines in the order the page sent them. */
const PRICING = {
  items: [
    { product_id: "p-coffee", quantity: 1, unit_price: 27000 },
    { product_id: "p-tea", quantity: 2, unit_price: 20000 },
  ],
  subtotal: 67000,
  service_charge: 0,
  tax: 6700,
  total: 73700,
};

const cartOf = (items: QrOrderCartLine[], pricing: QrOrderCart["pricing"] = null): QrOrderCart => ({ items, pricing });

test("reads the server's prices only from an answer that carries all of it", () => {
  assert.deepEqual(readQrOrderPricing(PRICING), PRICING);

  for (const malformed of [
    undefined,
    null,
    "73700",
    {},
    { ...PRICING, items: "two lines" },
    { ...PRICING, items: [] },
    { ...PRICING, items: [{ product_id: "p-coffee", quantity: 1 }] },
    { ...PRICING, total: "73700" },
    { ...PRICING, tax: null },
  ]) {
    assert.equal(readQrOrderPricing(malformed), undefined);
  }
});

test("puts the server's prices on the lines it priced, in the order it priced them", () => {
  const before = cartOf([COFFEE, TEA]);

  const priced = cartWithServerPricing(before, PRICING);

  assert.deepEqual(priced.items, [
    { ...COFFEE, price: 27000 },
    { ...TEA, price: 20000 },
  ]);
  assert.equal(priced.pricing, PRICING);

  // The cart it was given is not changed underneath the page.
  assert.equal(before.items[0].price, 25000);
});

test("leaves a line alone when the server's line is another product, or there is none", () => {
  // The lines come back by position. A line that is not the product the
  // server's line names was not priced by it, so its price stays the menu's.
  const lemonTea = { ...TEA, productId: "p-tea-lemon", price: 21000 };

  const otherProduct = cartWithServerPricing(cartOf([COFFEE, lemonTea]), PRICING);
  assert.deepEqual(otherProduct.items, [{ ...COFFEE, price: 27000 }, lemonTea]);

  const shorterAnswer = cartWithServerPricing(cartOf([COFFEE, TEA]), {
    ...PRICING,
    items: [PRICING.items[0]],
  });
  assert.deepEqual(shorterAnswer.items, [{ ...COFFEE, price: 27000 }, TEA]);
});

test("forgets the server's totals when a line's quantity changes, and keeps its line prices", () => {
  // The totals were worked out for the cart that was sent. After a change that
  // cart is another order, whose totals the page works out again from the
  // menu's settings. The prices the server priced the lines at stay: they are
  // the current prices, whatever the quantity.
  const priced = cartWithServerPricing(cartOf([COFFEE, TEA]), PRICING);
  const changed = cartWithChangedQuantity(priced, "l-1", 1);

  assert.equal(changed.pricing, null);
  assert.deepEqual(changed.items, [{ ...COFFEE, price: 27000, quantity: 2 }, { ...TEA, price: 20000 }]);
});

test("keeps the cart, and the server's prices, when a press changes nothing", () => {
  const atTheLimit = cartOf([{ ...COFFEE, quantity: 50 }, TEA], PRICING);

  assert.equal(cartWithChangedQuantity(atTheLimit, "l-1", 1), atTheLimit);
  assert.equal(cartWithChangedQuantity(atTheLimit, "l-no-such-line", 1), atTheLimit);
});

test("shows the server's totals once it has given them, and the page's own before that", () => {
  assert.deepEqual(qrOrderShownTotals(cartOf([COFFEE, TEA]), OWN_TOTALS), OWN_TOTALS);

  assert.deepEqual(qrOrderShownTotals(cartOf([COFFEE, TEA], PRICING), OWN_TOTALS), {
    subtotal: 67000,
    serviceCharge: 0,
    tax: 6700,
    total: 73700,
  });
});

test("sends the order again after one taken number, and starts again after two in a row", () => {
  assert.equal(afterOrderNumberTaken(0), "send again");
  assert.equal(afterOrderNumberTaken(1), "send again");
  assert.equal(afterOrderNumberTaken(2), "start again");
  assert.equal(afterOrderNumberTaken(3), "start again");
});
