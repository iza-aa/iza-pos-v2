/*
 * The tests run this file straight on Node, so modules used at runtime are
 * imported with their .ts extension. Types are erased and need none.
 */
import { getBundleLineName } from "../orders/qrOrderPricing.ts";

/*
 * Quantity changes on the customer cart, shared by the menu's cart drawer and
 * the checkout page.
 */

export type CartQuantityLine = {
  id: string;
  quantity: number;
  variants?: unknown[] | null;
};

/** The marker the menu writes on a cart line it added from a bundle. */
type BundleMarker = Record<string, unknown>;

function getBundleMarker(variants: unknown[] | null | undefined): BundleMarker | null {
  if (!Array.isArray(variants)) return null;

  return (variants.find((variant) => getBundleLineName([variant]) !== null) as BundleMarker | undefined) ?? null;
}

/** Whether two lines were added from the same bundle, whatever set they are part of. */
function fromSameBundle(left: BundleMarker | null, right: BundleMarker | null): boolean {
  if (!left || !right) return false;

  if (typeof left.bundleId === "string" && typeof right.bundleId === "string") {
    return left.bundleId === right.bundleId;
  }

  return left.bundleId === undefined && right.bundleId === undefined && left.optionName === right.optionName;
}

/**
 * The cart after one press of a quantity button.
 *
 * A plain line moves by one. A bundle line moves by one whole set of its
 * bundle, together with the other lines of that bundle: the bundle price only
 * applies to whole sets, so a line moved on its own could no longer be priced.
 * A press that would take a line past `maxLineQuantity` leaves the cart as it
 * is.
 */
export function changeCartQuantity<T extends CartQuantityLine>(
  cart: T[],
  itemId: string,
  change: 1 | -1,
  maxLineQuantity: number,
): T[] {
  const target = cart.find((line) => line.id === itemId);
  if (!target) return cart;

  const marker = getBundleMarker(target.variants);
  const setQuantity = Number(marker?.bundleQuantity);
  // A bundle line from an older cart does not say how much one set holds.
  const isBundleLine = marker !== null && Number.isInteger(setQuantity) && setQuantity > 0;

  if (!isBundleLine) {
    const quantity = target.quantity + change;
    if (quantity <= 0) return cart.filter((line) => line.id !== itemId);
    if (quantity > maxLineQuantity) return cart;

    return cart.map((line) => (line.id === itemId ? { ...line, quantity } : line));
  }

  const inSameBundle = (line: T) => fromSameBundle(getBundleMarker(line.variants), marker);
  // Every line moves by what one set holds of its own product.
  const perSet = (line: T) => {
    const own = Number(getBundleMarker(line.variants)?.bundleQuantity);
    return Number.isInteger(own) && own > 0 ? own : setQuantity;
  };

  if (change > 0 && cart.some((line) => inSameBundle(line) && line.quantity + perSet(line) > maxLineQuantity)) {
    return cart;
  }

  return cart
    .map((line) => (inSameBundle(line) ? { ...line, quantity: line.quantity + perSet(line) * change } : line))
    .filter((line) => line.quantity > 0);
}
