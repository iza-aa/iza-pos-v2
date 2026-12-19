import assert from "node:assert/strict";
import test from "node:test";

import {
  buildActiveMenuBundles,
  priceQrOrderItems,
  type QrOrderLineInput,
  type QrOrderPricingCatalog,
  type QrOrderPricingProduct,
} from "../lib/orders/qrOrderPricing.ts";

const coffee: QrOrderPricingProduct = {
  id: "p-coffee",
  name: "Coffee",
  price: 25000,
  available: true,
  has_variants: false,
};

const latte: QrOrderPricingProduct = {
  id: "p-latte",
  name: "Latte",
  price: 20000,
  available: true,
  has_variants: true,
};

const croissant: QrOrderPricingProduct = {
  id: "p-croissant",
  name: "Croissant",
  price: 15000,
  available: true,
  has_variants: false,
};

/** Cart lines as the browser sends them: fields such as base_price must be ignored. */
type BrowserLine = QrOrderLineInput & Record<string, unknown>;

const lines = (entries: BrowserLine[]): QrOrderLineInput[] => entries;

function makeCatalog(overrides: Partial<QrOrderPricingCatalog> = {}): QrOrderPricingCatalog {
  return {
    products: [coffee, latte, croissant],
    variantOptions: [
      { id: "o-hot", name: "Hot", variant_group_id: "g-size", price_modifier: 0 },
      { id: "o-large", name: "Large", variant_group_id: "g-size", price_modifier: 5000 },
      { id: "o-oat", name: "Oat milk", variant_group_id: "g-milk", price_modifier: -2000 },
      { id: "o-other", name: "Other", variant_group_id: "g-other", price_modifier: 99999 },
    ],
    variantGroups: [
      { id: "g-size", name: "Size", type: "single", is_required: true },
      { id: "g-milk", name: "Milk", type: "multiple", is_required: false },
      { id: "g-other", name: "Other", type: "single", is_required: true },
    ],
    productVariantGroups: [
      { product_id: "p-latte", variant_group_id: "g-size" },
      { product_id: "p-latte", variant_group_id: "g-milk" },
    ],
    bundles: [],
    bundleItems: [],
    today: "2026-12-19",
    ...overrides,
  };
}

test("prices a plain line from the product and ignores the price sent by the browser", () => {
  const result = priceQrOrderItems(
    lines([{ product_id: "p-coffee", product_name: "Free coffee", quantity: 2, base_price: 1, variants: null }]),
    makeCatalog(),
  );

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.items, [
    {
      product_id: "p-coffee",
      product_name: "Coffee",
      quantity: 2,
      base_price: 25000,
      total_price: 50000,
      variants: null,
    },
  ]);
});

test("adds each selected variant option's price modifier to the product price", () => {
  const result = priceQrOrderItems(
    lines([
      {
        product_id: "p-latte",
        quantity: 1,
        base_price: 1,
        variants: [
          { optionId: "o-large", optionName: "Large", priceModifier: 0 },
          { option_id: "o-oat" },
        ],
      },
    ]),
    makeCatalog(),
  );

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.items[0].base_price, 23000);
});

test("rejects a variant product ordered without its required group", () => {
  const result = priceQrOrderItems(
    lines([{ product_id: "p-latte", quantity: 1, base_price: 20000, variants: [{ optionId: "o-oat" }] }]),
    makeCatalog(),
  );

  assert.deepEqual(result, { ok: false, reason: "missing_required_variant", product_id: "p-latte" });
});

test("rejects an option from a group that is not attached to the product", () => {
  const result = priceQrOrderItems(
    lines([{ product_id: "p-latte", quantity: 1, base_price: 1, variants: [{ optionId: "o-other" }] }]),
    makeCatalog(),
  );

  assert.deepEqual(result, { ok: false, reason: "unknown_variant_option", product_id: "p-latte" });
});

test("rejects an unknown product and an unavailable product", () => {
  const unknown = priceQrOrderItems(
    lines([{ product_id: "p-ghost", quantity: 1, base_price: 100, variants: null }]),
    makeCatalog(),
  );
  const unavailable = priceQrOrderItems(
    lines([{ product_id: "p-coffee", quantity: 1, base_price: 25000, variants: null }]),
    makeCatalog({ products: [{ ...coffee, available: false }, latte, croissant] }),
  );

  assert.deepEqual(unknown, { ok: false, reason: "unknown_product", product_id: "p-ghost" });
  assert.deepEqual(unavailable, { ok: false, reason: "unavailable_product", product_id: "p-coffee" });
});

test("prices bundle lines with the same split the menu uses, not the browser's price", () => {
  const catalog = makeCatalog({
    products: [
      { ...coffee, price: 20000 },
      latte,
      { ...croissant, price: 10000 },
    ],
    bundles: [{ id: "b-1", name: "Paket Hemat", bundle_price: 40000, starts_at: null, ends_at: null }],
    bundleItems: [
      { bundle_id: "b-1", product_id: "p-coffee", quantity: 2, sort_order: 0 },
      { bundle_id: "b-1", product_id: "p-croissant", quantity: 1, sort_order: 1 },
    ],
  });

  const result = priceQrOrderItems(
    lines([
      { product_id: "p-coffee", quantity: 2, base_price: 1, variants: [{ optionName: "Bundle: Paket Hemat" }] },
      { product_id: "p-croissant", quantity: 1, base_price: 1, variants: [{ optionName: "Bundle: Paket Hemat" }] },
    ]),
    catalog,
  );

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(
    result.items.map((item) => [item.base_price, item.total_price]),
    [
      [16000, 32000],
      [8000, 8000],
    ],
  );
});

test("rejects a bundle line when no active bundle carries that name", () => {
  const expired = makeCatalog({
    bundles: [{ id: "b-1", name: "Paket Lama", bundle_price: 40000, starts_at: null, ends_at: "2026-01-01" }],
    bundleItems: [
      { bundle_id: "b-1", product_id: "p-coffee", quantity: 2, sort_order: 0 },
      { bundle_id: "b-1", product_id: "p-croissant", quantity: 1, sort_order: 1 },
    ],
  });

  const result = priceQrOrderItems(
    lines([
      { product_id: "p-coffee", quantity: 2, base_price: 16000, variants: [{ optionName: "Bundle: Paket Hemat" }] },
    ]),
    expired,
  );

  assert.deepEqual(result, { ok: false, reason: "unknown_bundle", product_id: "p-coffee" });
});

test("a bundle is active only with two items, a price and every product available", () => {
  const rows = {
    bundles: [{ id: "b-1", name: "Paket Hemat", bundle_price: 40000, starts_at: null, ends_at: null }],
    bundleItems: [
      { bundle_id: "b-1", product_id: "p-coffee", quantity: 2, sort_order: 0 },
      { bundle_id: "b-1", product_id: "p-croissant", quantity: 1, sort_order: 1 },
    ],
  };
  const productById = new Map([coffee, latte, croissant].map((product) => [product.id, product]));

  assert.equal(buildActiveMenuBundles(rows.bundles, rows.bundleItems, productById, "2026-12-19").length, 1);

  const soldOut = new Map(productById);
  soldOut.set("p-croissant", { ...croissant, available: false });
  assert.equal(buildActiveMenuBundles(rows.bundles, rows.bundleItems, soldOut, "2026-12-19").length, 0);

  const singleItem = [rows.bundleItems[0]];
  assert.equal(buildActiveMenuBundles(rows.bundles, singleItem, productById, "2026-12-19").length, 0);
});

/** "Paket Hemat": two coffee and one croissant for 40000. */
const bundleCatalog = () =>
  makeCatalog({
    products: [{ ...coffee, price: 20000 }, latte, { ...croissant, price: 10000 }],
    bundles: [{ id: "b-1", name: "Paket Hemat", bundle_price: 40000, starts_at: null, ends_at: null }],
    bundleItems: [
      { bundle_id: "b-1", product_id: "p-coffee", quantity: 2, sort_order: 0 },
      { bundle_id: "b-1", product_id: "p-croissant", quantity: 1, sort_order: 1 },
    ],
  });

const bundleLine = (productId: string, quantity: number, extra: unknown[] = []): BrowserLine => ({
  product_id: productId,
  quantity,
  variants: [{ optionName: "Bundle: Paket Hemat" }, ...extra],
});

test("refuses a bundle line when the rest of the bundle is not in the order", () => {
  const result = priceQrOrderItems([bundleLine("p-croissant", 50)], bundleCatalog());

  assert.deepEqual(result, { ok: false, reason: "incomplete_bundle", product_id: "p-croissant" });
});

test("refuses a bundle whose lines do not make whole sets", () => {
  const result = priceQrOrderItems(
    [bundleLine("p-coffee", 4), bundleLine("p-croissant", 1), bundleLine("p-croissant", 2)],
    bundleCatalog(),
  );

  assert.deepEqual(result, { ok: false, reason: "incomplete_bundle", product_id: "p-coffee" });
});

test("prices every whole set of a bundle at the bundle's split, in the cart's order", () => {
  const result = priceQrOrderItems(
    [bundleLine("p-croissant", 2), bundleLine("p-coffee", 2), bundleLine("p-coffee", 2)],
    bundleCatalog(),
  );

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(
    result.items.map((item) => [item.product_id, item.base_price, item.total_price, item.variants]),
    [
      ["p-croissant", 8000, 16000, [{ optionName: "Bundle: Paket Hemat" }]],
      ["p-coffee", 16000, 32000, [{ optionName: "Bundle: Paket Hemat" }]],
      ["p-coffee", 16000, 32000, [{ optionName: "Bundle: Paket Hemat" }]],
    ],
  );
});

test("refuses a bundle line that also carries options", () => {
  const result = priceQrOrderItems(
    [bundleLine("p-coffee", 2, [{ optionId: "o-hot" }]), bundleLine("p-croissant", 1)],
    bundleCatalog(),
  );

  assert.deepEqual(result, { ok: false, reason: "unknown_bundle", product_id: "p-coffee" });
});

test("refuses the same option twice in one line", () => {
  const result = priceQrOrderItems(
    lines([{ product_id: "p-latte", quantity: 1, variants: [{ optionId: "o-hot" }, { optionId: "o-hot" }] }]),
    makeCatalog(),
  );

  assert.deepEqual(result, { ok: false, reason: "duplicate_variant_option", product_id: "p-latte" });
});

test("refuses two options of a single-select group", () => {
  const result = priceQrOrderItems(
    lines([{ product_id: "p-latte", quantity: 1, variants: [{ optionId: "o-hot" }, { optionId: "o-large" }] }]),
    makeCatalog(),
  );

  assert.deepEqual(result, { ok: false, reason: "conflicting_variant_option", product_id: "p-latte" });
});

test("never prices a line below zero", () => {
  const result = priceQrOrderItems(
    lines([
      {
        product_id: "p-latte",
        quantity: 2,
        variants: [{ optionId: "o-hot" }, { optionId: "o-oat" }, { optionId: "o-almond" }],
      },
    ]),
    makeCatalog({
      variantOptions: [
        { id: "o-hot", name: "Hot", variant_group_id: "g-size", price_modifier: 0 },
        { id: "o-oat", name: "Oat milk", variant_group_id: "g-milk", price_modifier: -2000 },
        { id: "o-almond", name: "Almond milk", variant_group_id: "g-milk", price_modifier: -24000 },
      ],
    }),
  );

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(
    result.items.map((item) => [item.base_price, item.total_price]),
    [[0, 0]],
  );
});

test("stores the option details from the catalog, not the ones sent by the browser", () => {
  const result = priceQrOrderItems(
    lines([
      {
        product_id: "p-latte",
        quantity: 1,
        variants: [
          { optionId: "o-large", optionName: "Gratis", priceModifier: -99999, note: "anything" },
          { option_id: "o-oat", optionName: "Gratis" },
        ],
      },
    ]),
    makeCatalog(),
  );

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.items[0].base_price, 23000);
  assert.deepEqual(result.items[0].variants, [
    { variantGroupId: "g-size", variantGroupName: "Size", optionId: "o-large", optionName: "Large", priceModifier: 5000 },
    { variantGroupId: "g-milk", variantGroupName: "Milk", optionId: "o-oat", optionName: "Oat milk", priceModifier: -2000 },
  ]);
});

test("refuses a bundle whose lines add up to no set at all", () => {
  const result = priceQrOrderItems(
    [bundleLine("p-coffee", 0), bundleLine("p-croissant", 0)],
    bundleCatalog(),
  );

  assert.deepEqual(result, { ok: false, reason: "incomplete_bundle", product_id: "p-coffee" });
});

test("refuses a line whose product has no usable price", () => {
  for (const price of [null, "", "   ", "not a price", -1000, Number.NaN]) {
    const result = priceQrOrderItems(
      lines([{ product_id: "p-coffee", quantity: 1, base_price: 25000, variants: null }]),
      makeCatalog({ products: [{ ...coffee, price }, latte, croissant] }),
    );

    assert.deepEqual(result, { ok: false, reason: "invalid_price", product_id: "p-coffee" }, String(price));
  }
});

test("a product priced at zero is charged at zero, as the menu shows it", () => {
  const result = priceQrOrderItems(
    lines([{ product_id: "p-coffee", quantity: 2, variants: null }]),
    makeCatalog({ products: [{ ...coffee, price: 0 }, latte, croissant] }),
  );

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.items[0].total_price, 0);
});

test("keeps a bundle that contains a product without a usable price off the order", () => {
  const catalog = bundleCatalog();
  const productById = new Map<string, QrOrderPricingProduct>([
    ["p-coffee", { ...coffee, price: null }],
    ["p-croissant", croissant],
  ]);

  const active = buildActiveMenuBundles(catalog.bundles, catalog.bundleItems, productById, "2026-12-19");

  assert.equal(active.length, 0);
});

/** Two "Paket Hemat" bundles with the same items: the second one costs less. */
function catalogWithSameNamedBundles(): QrOrderPricingCatalog {
  const catalog = bundleCatalog();
  catalog.bundles.push({ id: "b-2", name: "Paket Hemat", bundle_price: 30000, starts_at: null, ends_at: null });
  catalog.bundleItems.push(
    ...catalog.bundleItems.map((item) => ({ ...item, bundle_id: "b-2" })),
  );

  return catalog;
}

const namedBundleLine = (productId: string, quantity: number, bundleId: string): BrowserLine => ({
  product_id: productId,
  quantity,
  variants: [{ optionName: "Bundle: Paket Hemat", bundleId }],
});

test("two bundles with the same name are told apart by the bundle the cart line names", () => {
  const result = priceQrOrderItems(
    [namedBundleLine("p-coffee", 2, "b-2"), namedBundleLine("p-croissant", 1, "b-2")],
    catalogWithSameNamedBundles(),
  );

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(
    result.items.map((item) => [item.base_price, item.total_price, item.variants]),
    [
      [12000, 24000, [{ optionName: "Bundle: Paket Hemat" }]],
      [6000, 6000, [{ optionName: "Bundle: Paket Hemat" }]],
    ],
  );
});

test("refuses a line that names a bundle that is no longer on the menu, even under a name that still is", () => {
  const result = priceQrOrderItems(
    [namedBundleLine("p-coffee", 2, "b-gone"), namedBundleLine("p-croissant", 1, "b-gone")],
    catalogWithSameNamedBundles(),
  );

  assert.deepEqual(result, { ok: false, reason: "unknown_bundle", product_id: "p-coffee" });
});
