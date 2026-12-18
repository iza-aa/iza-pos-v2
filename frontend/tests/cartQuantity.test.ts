import assert from "node:assert/strict";
import test from "node:test";

import { changeCartQuantity, type CartQuantityLine } from "../lib/customer/cartQuantity.ts";

const MAX_LINE_QUANTITY = 50;

/** "Paket Hemat" as the menu adds it: two coffee and one croissant per set. */
const bundleCart = (): CartQuantityLine[] => [
  {
    id: "c-1",
    quantity: 2,
    variants: [{ optionName: "Bundle: Paket Hemat", bundleId: "b-1", bundleQuantity: 2 }],
  },
  {
    id: "c-2",
    quantity: 1,
    variants: [{ optionName: "Bundle: Paket Hemat", bundleId: "b-1", bundleQuantity: 1 }],
  },
];

test("moves a plain line by one and drops it at zero", () => {
  const cart: CartQuantityLine[] = [{ id: "a", quantity: 1, variants: null }];

  assert.deepEqual(changeCartQuantity(cart, "a", 1, MAX_LINE_QUANTITY), [{ id: "a", quantity: 2, variants: null }]);
  assert.deepEqual(changeCartQuantity(cart, "a", -1, MAX_LINE_QUANTITY), []);
});

test("does not move a plain line past the most an order line may hold", () => {
  const cart: CartQuantityLine[] = [{ id: "a", quantity: 50, variants: null }];

  assert.equal(changeCartQuantity(cart, "a", 1, MAX_LINE_QUANTITY), cart);
});

test("changes every line of a bundle by one whole set", () => {
  const twoSets = bundleCart().map((line) => ({ ...line, quantity: line.quantity * 2 }));

  assert.deepEqual(changeCartQuantity(bundleCart(), "c-1", 1, MAX_LINE_QUANTITY), twoSets);
  assert.deepEqual(changeCartQuantity(twoSets, "c-2", -1, MAX_LINE_QUANTITY), bundleCart());
  assert.deepEqual(changeCartQuantity(bundleCart(), "c-2", -1, MAX_LINE_QUANTITY), []);
});

test("leaves the cart alone when one more set would push a line past the most it may hold", () => {
  const cart = bundleCart().map((line) => ({ ...line, quantity: line.id === "c-1" ? 50 : 25 }));

  assert.equal(changeCartQuantity(cart, "c-1", 1, MAX_LINE_QUANTITY), cart);
});

test("tells bundles with the same name apart by the bundle the line names", () => {
  const otherBundle: CartQuantityLine = {
    id: "d-1",
    quantity: 3,
    variants: [{ optionName: "Bundle: Paket Hemat", bundleId: "b-2", bundleQuantity: 3 }],
  };
  const cart = [...bundleCart(), otherBundle];
  const twoSets = bundleCart().map((line) => ({ ...line, quantity: line.quantity * 2 }));

  assert.deepEqual(changeCartQuantity(cart, "d-1", -1, MAX_LINE_QUANTITY), bundleCart());
  assert.deepEqual(changeCartQuantity(cart, "c-1", 1, MAX_LINE_QUANTITY), [...twoSets, otherBundle]);
});

test("moves a bundle line from an older cart, which does not say how much one set holds, by one", () => {
  const cart: CartQuantityLine[] = [
    { id: "c-1", quantity: 2, variants: [{ optionName: "Bundle: Paket Hemat" }] },
    { id: "c-2", quantity: 1, variants: [{ optionName: "Bundle: Paket Hemat" }] },
  ];

  assert.deepEqual(changeCartQuantity(cart, "c-2", -1, MAX_LINE_QUANTITY), [cart[0]]);
});

test("leaves the cart alone for a line it does not hold", () => {
  const cart = bundleCart();

  assert.equal(changeCartQuantity(cart, "nope", 1, MAX_LINE_QUANTITY), cart);
});
