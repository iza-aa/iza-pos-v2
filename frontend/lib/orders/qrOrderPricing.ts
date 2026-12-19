/*
 * Server-side pricing for customer QR orders.
 *
 * The browser only says which product, how many and which options. The price
 * of every line is computed here from the catalog, using the same rules the
 * customer menu uses, so a tampered cart cannot choose its own total.
 */

export type QrOrderPricingProduct = {
  id: string;
  name: string;
  price: number | string | null;
  available: boolean | null;
  has_variants: boolean | null;
};

export type QrOrderPricingVariantOption = {
  id: string;
  name: string | null;
  variant_group_id: string | null;
  price_modifier: number | string | null;
};

export type QrOrderPricingVariantGroup = {
  id: string;
  name: string | null;
  /** `single` or `multiple`, as the menu's option picker reads it. */
  type: string | null;
  is_required: boolean | null;
};

export type QrOrderPricingProductVariantGroup = {
  product_id: string | null;
  variant_group_id: string | null;
};

export type QrOrderPricingBundle = {
  id: string;
  name: string | null;
  bundle_price: number | string | null;
  starts_at: string | null;
  ends_at: string | null;
};

export type QrOrderPricingBundleItem = {
  bundle_id: string | null;
  product_id: string | null;
  quantity: number | string | null;
  sort_order: number | string | null;
};

export type QrOrderPricingCatalog = {
  products: QrOrderPricingProduct[];
  variantOptions: QrOrderPricingVariantOption[];
  variantGroups: QrOrderPricingVariantGroup[];
  productVariantGroups: QrOrderPricingProductVariantGroup[];
  bundles: QrOrderPricingBundle[];
  bundleItems: QrOrderPricingBundleItem[];
  today: string;
};

export type QrOrderLineInput = {
  product_id: string;
  quantity: number;
  variants?: unknown[] | null;
};

/** One chosen option as it is stored: the catalog's copy, never the browser's. */
export type QrOrderItemVariant = {
  variantGroupId: string;
  variantGroupName: string;
  optionId: string;
  optionName: string;
  priceModifier: number;
};

/**
 * What a bundle line carries, in the shape the menu's order details expect.
 * The menu also names the bundle by id, so that two bundles with the same
 * name are still told apart.
 */
export type QrOrderBundleMarker = { optionName: string; bundleId?: string };

export type PricedQrOrderItem = {
  product_id: string;
  product_name: string;
  quantity: number;
  base_price: number;
  total_price: number;
  variants: QrOrderItemVariant[] | QrOrderBundleMarker[] | null;
};

export type QrOrderPricingFailure =
  | "unknown_product"
  | "unavailable_product"
  | "missing_required_variant"
  | "unknown_variant_option"
  | "duplicate_variant_option"
  | "conflicting_variant_option"
  | "unknown_bundle"
  | "incomplete_bundle"
  | "invalid_price";

export type QrOrderPricingResult =
  | { ok: true; items: PricedQrOrderItem[] }
  | { ok: false; reason: QrOrderPricingFailure; product_id: string };

export type ActiveMenuBundleItem = {
  productId: string;
  quantity: number;
  unitPrice: number;
  available: boolean;
};

export type ActiveMenuBundle = {
  id: string;
  name: string;
  bundlePrice: number;
  normalPrice: number;
  items: ActiveMenuBundleItem[];
};

const BUNDLE_MARKER_PREFIX = "Bundle: ";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The catalog price as a number of rupiah, or null when the catalog holds
 * nothing that can be charged: blank, not a number, or negative.
 */
function parseUnitPrice(price: number | string | null | undefined): number | null {
  if (typeof price === "string" && price.trim() === "") return null;
  if (typeof price !== "number" && typeof price !== "string") return null;

  const parsed = Number(price);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/** The marker a cart line carries when it was added as part of a menu bundle. */
function findBundleLineMarker(variants: unknown[] | null | undefined): Record<string, unknown> | null {
  if (!Array.isArray(variants)) return null;

  for (const variant of variants) {
    if (!isRecord(variant) || typeof variant.optionName !== "string") continue;
    if (!variant.optionName.startsWith(BUNDLE_MARKER_PREFIX)) continue;

    return variant;
  }

  return null;
}

/** The bundle name a cart line carries when it was added as part of a menu bundle. */
export function getBundleLineName(variants: unknown[] | null | undefined): string | null {
  const marker = findBundleLineMarker(variants);

  return marker === null ? null : (marker.optionName as string).slice(BUNDLE_MARKER_PREFIX.length).trim();
}

/** The id of the bundle a cart line names, when the menu wrote one next to its name. */
function getBundleLineId(variants: unknown[] | null | undefined): string | null {
  const bundleId = findBundleLineMarker(variants)?.bundleId;

  return typeof bundleId === "string" && bundleId !== "" ? bundleId : null;
}

/**
 * Mirrors the bundle list the customer menu shows: date window, at least two
 * items, a bundle price, and every product present, available and priced.
 */
export function buildActiveMenuBundles(
  bundles: QrOrderPricingBundle[],
  bundleItems: QrOrderPricingBundleItem[],
  productById: Map<string, QrOrderPricingProduct>,
  today: string,
): ActiveMenuBundle[] {
  return bundles
    .filter((bundle) => {
      const startsAt = bundle.starts_at ? String(bundle.starts_at).slice(0, 10) : "";
      const endsAt = bundle.ends_at ? String(bundle.ends_at).slice(0, 10) : "";
      return (!startsAt || startsAt <= today) && (!endsAt || endsAt >= today);
    })
    .flatMap((bundle) => {
      let complete = true;
      const items = bundleItems
        .filter((item) => item.bundle_id === bundle.id)
        .sort((left, right) => Number(left.sort_order ?? 0) - Number(right.sort_order ?? 0))
        .map((item) => {
          const product = item.product_id ? productById.get(item.product_id) : undefined;
          const unitPrice = product ? parseUnitPrice(product.price) : null;

          // A product that is missing from the catalog, or that has no price
          // that can be charged, takes the whole bundle off the menu.
          if (!product || unitPrice === null) {
            complete = false;
            return null;
          }

          return {
            productId: product.id,
            quantity: Math.max(1, Math.floor(Number(item.quantity ?? 1))),
            unitPrice,
            available: product.available === true,
          };
        })
        .filter((item): item is ActiveMenuBundleItem => item !== null);

      const bundlePrice = Number(bundle.bundle_price) || 0;
      if (!complete || items.length < 2 || bundlePrice <= 0 || !items.every((item) => item.available)) {
        return [];
      }

      return [
        {
          id: bundle.id,
          name: bundle.name || "Menu Bundle",
          bundlePrice,
          normalPrice: items.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0),
          items,
        },
      ];
    });
}

/** How many of each product one set of the bundle holds. */
function bundleQuantities(bundle: ActiveMenuBundle): Map<string, number> {
  const quantities = new Map<string, number>();

  for (const item of bundle.items) {
    quantities.set(item.productId, (quantities.get(item.productId) ?? 0) + item.quantity);
  }

  return quantities;
}

/** The per-unit price a bundle line gets when the bundle price is split by normal price. */
export function getBundleLineUnitPrice(bundle: ActiveMenuBundle, productId: string): number | null {
  const rows = bundle.items.filter((item) => item.productId === productId);
  if (rows.length === 0) return null;

  const bundleQuantity = rows.reduce((sum, row) => sum + row.quantity, 0);
  const lineNormalTotal = rows.reduce((sum, row) => sum + row.unitPrice * row.quantity, 0);
  const lineBundleTotal = Math.round((lineNormalTotal / Math.max(1, bundle.normalPrice)) * bundle.bundlePrice);

  return Math.max(0, Math.round(lineBundleTotal / bundleQuantity));
}

type ResolvedLine =
  | { price: number; variants: QrOrderItemVariant[] | null }
  | { reason: QrOrderPricingFailure };

/**
 * Prices a line that is not part of a bundle: the product price plus the
 * catalog's modifier for each chosen option. The stored options are rebuilt
 * from the catalog, so whatever else the browser wrote is dropped.
 */
function resolveLineVariants(
  line: QrOrderLineInput,
  product: QrOrderPricingProduct,
  catalog: QrOrderPricingCatalog,
  groupById: Map<string, QrOrderPricingVariantGroup>,
  optionById: Map<string, QrOrderPricingVariantOption>,
): ResolvedLine {
  const groupIdsForProduct = new Set(
    catalog.productVariantGroups
      .filter((row) => row.product_id === product.id && row.variant_group_id)
      .map((row) => row.variant_group_id as string),
  );
  const chosenInGroup = new Set<string>();
  const chosenOptionIds = new Set<string>();
  const variants: QrOrderItemVariant[] = [];
  let modifiersTotal = 0;

  for (const variant of line.variants ?? []) {
    if (!isRecord(variant)) return { reason: "unknown_variant_option" };

    const optionId =
      typeof variant.optionId === "string"
        ? variant.optionId
        : typeof variant.option_id === "string"
          ? variant.option_id
          : null;
    const option = optionId ? optionById.get(optionId) : undefined;

    if (!option?.variant_group_id || !groupIdsForProduct.has(option.variant_group_id)) {
      return { reason: "unknown_variant_option" };
    }
    if (chosenOptionIds.has(option.id)) return { reason: "duplicate_variant_option" };

    const group = groupById.get(option.variant_group_id);
    if (group?.type === "single" && chosenInGroup.has(group.id)) {
      return { reason: "conflicting_variant_option" };
    }

    chosenOptionIds.add(option.id);
    chosenInGroup.add(option.variant_group_id);

    const priceModifier = Number(option.price_modifier) || 0;
    modifiersTotal += priceModifier;
    variants.push({
      variantGroupId: option.variant_group_id,
      variantGroupName: group?.name ?? "",
      optionId: option.id,
      optionName: option.name ?? "",
      priceModifier,
    });
  }

  const skippedRequiredGroup = catalog.variantGroups.some(
    (group) => group.is_required === true && groupIdsForProduct.has(group.id) && !chosenInGroup.has(group.id),
  );

  if (skippedRequiredGroup) return { reason: "missing_required_variant" };

  return {
    price: Math.max(0, (parseUnitPrice(product.price) ?? 0) + modifiersTotal),
    variants: variants.length > 0 ? variants : null,
  };
}

type BundleLine = { index: number; line: QrOrderLineInput; product: QrOrderPricingProduct };

/** The lines added from one bundle, and what their marker says about it. */
type MarkedBundleLines = { id: string | null; name: string; lines: BundleLine[] };

/**
 * How many whole sets of the bundle the lines make, or null when they are not
 * whole sets: every product, in the bundle's own quantities. The bundle price
 * only ever applies to complete sets.
 */
function countBundleSets(lines: BundleLine[], bundle: ActiveMenuBundle): number | null {
  const quantities = bundleQuantities(bundle);
  const orderedByProduct = new Map<string, number>();

  for (const { line, product } of lines) {
    orderedByProduct.set(product.id, (orderedByProduct.get(product.id) ?? 0) + line.quantity);
  }

  if (orderedByProduct.size !== quantities.size) return null;

  let sets: number | null = null;

  for (const [productId, bundleQuantity] of quantities) {
    const ordered = orderedByProduct.get(productId) ?? 0;

    if (ordered % bundleQuantity !== 0) return null;

    const productSets = ordered / bundleQuantity;
    if (sets !== null && sets !== productSets) return null;
    sets = productSets;
  }

  // Lines that add up to no set are no bundle order, whatever else they are.
  return sets !== null && sets >= 1 ? sets : null;
}

export function priceQrOrderItems(
  lines: QrOrderLineInput[],
  catalog: QrOrderPricingCatalog,
): QrOrderPricingResult {
  const productById = new Map(catalog.products.map((product) => [product.id, product]));
  const activeBundles = buildActiveMenuBundles(
    catalog.bundles,
    catalog.bundleItems,
    productById,
    catalog.today,
  );
  const groupById = new Map(catalog.variantGroups.map((group) => [group.id, group]));
  const optionById = new Map(catalog.variantOptions.map((option) => [option.id, option]));

  const items: PricedQrOrderItem[] = new Array(lines.length);
  const bundleLines = new Map<string, MarkedBundleLines>();

  for (const [index, line] of lines.entries()) {
    const product = productById.get(line.product_id);

    if (!product) return { ok: false, reason: "unknown_product", product_id: line.product_id };
    if (product.available !== true) return { ok: false, reason: "unavailable_product", product_id: line.product_id };
    if (parseUnitPrice(product.price) === null) {
      return { ok: false, reason: "invalid_price", product_id: line.product_id };
    }

    const bundleName = getBundleLineName(line.variants);

    if (bundleName !== null) {
      // A bundle line carries its marker and nothing else: its price is the
      // bundle's, so no option could be charged for.
      const carriesOptions = (line.variants ?? []).some((variant) => getBundleLineName([variant]) === null);
      if (carriesOptions) return { ok: false, reason: "unknown_bundle", product_id: product.id };

      const bundleId = getBundleLineId(line.variants);
      const key = bundleId === null ? `name:${bundleName}` : `id:${bundleId}`;
      const marked = bundleLines.get(key) ?? { id: bundleId, name: bundleName, lines: [] };
      marked.lines.push({ index, line, product });
      bundleLines.set(key, marked);
      continue;
    }

    const resolved = resolveLineVariants(line, product, catalog, groupById, optionById);
    if ("reason" in resolved) return { ok: false, reason: resolved.reason, product_id: product.id };

    items[index] = {
      product_id: product.id,
      product_name: product.name,
      quantity: line.quantity,
      base_price: resolved.price,
      total_price: resolved.price * line.quantity,
      variants: resolved.variants,
    };
  }

  for (const { id, name, lines: markedLines } of bundleLines.values()) {
    // A line that names a bundle by id means that bundle and no other, even
    // when another one is called the same.
    const candidates = activeBundles.filter((bundle) => (id === null ? bundle.name === name : bundle.id === id));
    const matched = candidates
      .map((bundle) => ({ bundle, sets: countBundleSets(markedLines, bundle) }))
      .find((candidate) => candidate.sets !== null);

    if (!matched) {
      return {
        ok: false,
        reason: candidates.length === 0 ? "unknown_bundle" : "incomplete_bundle",
        product_id: markedLines[0].product.id,
      };
    }

    for (const { index, line, product } of markedLines) {
      const unitPrice = getBundleLineUnitPrice(matched.bundle, product.id);
      if (unitPrice === null) return { ok: false, reason: "unknown_bundle", product_id: product.id };

      items[index] = {
        product_id: product.id,
        product_name: product.name,
        quantity: line.quantity,
        base_price: unitPrice,
        total_price: unitPrice * line.quantity,
        variants: [{ optionName: `${BUNDLE_MARKER_PREFIX}${matched.bundle.name}` }],
      };
    }
  }

  return { ok: true, items };
}
