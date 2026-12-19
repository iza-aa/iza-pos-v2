/*
 * The tests run this file straight on Node, so modules used at runtime are
 * imported with their .ts extension. Types are erased and need none.
 */
import { changeCartQuantity } from "../customer/cartQuantity.ts";
import { QR_ORDER_LIMITS } from "./qrOrderRequest.ts";
import type { QrOrderPricingQuote } from "./qrOrderService.ts";

/*
 * The customer's cart while they pay, and the prices shown with it.
 *
 * The page works out the totals from the prices the menu stored. The server
 * decides what the order really costs, and when it says that is something
 * else, its prices replace the page's: each line takes the price the server
 * priced it at, which stays with the line. What the server said the whole
 * order costs was worked out for the cart it was sent, so that does not
 * survive a change to the cart.
 */

/** One line of the customer's cart, as the menu stores it. */
export type QrOrderCartLine = {
  id: string;
  productId: string;
  name: string;
  price: number;
  quantity: number;
  image: string;
  variants?: unknown[];
};

export type QrOrderCart = {
  items: QrOrderCartLine[];
  /**
   * What the server last said the order costs, once it has said the order
   * costs something else. Null until then.
   */
  pricing: QrOrderPricingQuote | null;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isAmount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/**
 * The server's prices as the page can show them, or undefined when the answer
 * carries anything less: a price left out would be shown as a total.
 */
export function readQrOrderPricing(value: unknown): QrOrderPricingQuote | undefined {
  if (
    !isRecord(value) ||
    !Array.isArray(value.items) ||
    value.items.length === 0 ||
    !["subtotal", "service_charge", "tax", "total"].every((key) => isAmount(value[key]))
  ) {
    return undefined;
  }

  const items: QrOrderPricingQuote["items"] = [];

  for (const entry of value.items) {
    if (
      !isRecord(entry) ||
      typeof entry.product_id !== "string" ||
      !isAmount(entry.quantity) ||
      !isAmount(entry.unit_price)
    ) {
      return undefined;
    }

    items.push({
      product_id: entry.product_id,
      quantity: entry.quantity,
      unit_price: entry.unit_price,
    });
  }

  return {
    items,
    subtotal: value.subtotal as number,
    service_charge: value.service_charge as number,
    tax: value.tax as number,
    total: value.total as number,
  };
}

/**
 * The cart with the server's prices on its lines. The lines come back in the
 * order they were sent, so each one updates its own line. A line that is not
 * the product the server's line names was not priced by it, and keeps its
 * price.
 */
export function cartWithServerPricing(cart: QrOrderCart, pricing: QrOrderPricingQuote): QrOrderCart {
  return {
    items: cart.items.map((item, index) => {
      const line = pricing.items[index];

      return line && line.product_id === item.productId ? { ...item, price: line.unit_price } : item;
    }),
    pricing,
  };
}

/**
 * The cart after one press of a quantity button. What the server said the
 * order costs was worked out for the cart it was sent, so it does not
 * survive a change; its line prices stay, as they are the current prices. A
 * press that changes nothing returns the cart it was given.
 */
export function cartWithChangedQuantity(cart: QrOrderCart, lineId: string, change: 1 | -1): QrOrderCart {
  const items = changeCartQuantity(cart.items, lineId, change, QR_ORDER_LIMITS.maxLineQuantity);
  if (items === cart.items) return cart;

  return { items, pricing: null };
}

/** What the customer is shown, and so what the order then has to cost. */
export function qrOrderShownTotals(
  cart: QrOrderCart,
  ownTotals: { subtotal: number; serviceCharge: number; tax: number; total: number },
) {
  if (!cart.pricing) return ownTotals;

  const { subtotal, service_charge, tax, total } = cart.pricing;
  return { subtotal, serviceCharge: service_charge, tax, total };
}

/**
 * What to do when the server says the order's number is taken. Once can be
 * the order's own twin request, which the database let in first and which is
 * not read back yet: sending the order again under the same number finds it.
 * Twice in a row is a number another order really holds, which no retry gets
 * past. The order then starts again from a new number, which the page makes
 * when the customer goes on to pay again.
 */
export function afterOrderNumberTaken(timesInARow: number): "send again" | "start again" {
  return timesInARow >= 2 ? "start again" : "send again";
}
