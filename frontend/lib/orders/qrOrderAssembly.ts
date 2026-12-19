/*
 * The tests run this file straight on Node, so modules used at runtime are
 * imported with their .ts extension. Types are erased and need none.
 */
import { calculateOrderFinancialTotals } from "../services/bookkeeping/financialSettings.ts";
import type { BookkeepingFinancialSettings } from "../services/bookkeeping/bookkeepingTypes";
import type { PricedQrOrderItem } from "./qrOrderPricing";
import type { QrOrderRequestValue } from "./qrOrderRequest";
import type { KitchenRoutingStatus } from "./stationRouting";

/*
 * Builds the rows written for a customer QR order.
 *
 * Everything that matters comes from what the server verified: prices from
 * qrOrderPricing, the table from the QR token, the customer from a signed
 * token. The request only supplies names, notes, codes and quantities.
 */

export type QrOrderTableContext = {
  id: string;
  table_number: string;
};

export type QrOrderInsert = {
  order_number: string;
  customer_name: string;
  customer_id: string | null;
  table_number: string | null;
  table_id: null;
  table_session_id: string | null;
  order_source: "qr";
  order_type: "Dine in" | "Take Away";
  fulfillment_method: "table_service" | "counter_pickup";
  pickup_code: string | null;
  status: "new";
  subtotal: number;
  tax: number;
  discount: 0;
  total: number;
  payment_method: "QRIS";
  payment_status: "paid";
  notes: string | null;
};

export type QrOrderItemInsert = PricedQrOrderItem & {
  kitchen_status: KitchenRoutingStatus;
};

export type AssembleQrOrderInput = {
  request: QrOrderRequestValue;
  pricedItems: PricedQrOrderItem[];
  settings: BookkeepingFinancialSettings;
  /** The table the QR token resolved to; null for a takeaway order. */
  table: QrOrderTableContext | null;
  /** The code the server made for a takeaway order; null for a dine-in order. */
  pickupCode: string | null;
  /** `sub` of a verified customer token, or null for a guest. */
  customerId: string | null;
  kitchenStatusByProduct: ReadonlyMap<string, KitchenRoutingStatus>;
};

export type AssembledQrOrder = {
  order: QrOrderInsert;
  items: QrOrderItemInsert[];
  /** The order's totals, with the service charge the order row does not keep. */
  totals: ReturnType<typeof calculateOrderFinancialTotals>;
};

export function assembleQrOrder(input: AssembleQrOrderInput): AssembledQrOrder {
  const { request } = input;
  const isDineIn = request.order_type === "Dine in";

  if (isDineIn && !input.table) {
    throw new Error("A dine-in QR order needs a verified table.");
  }

  const itemsSubtotal = input.pricedItems.reduce((sum, item) => sum + item.total_price, 0);
  const totals = calculateOrderFinancialTotals(itemsSubtotal, input.settings, {
    orderType: request.order_type,
    fulfillmentMethod: request.fulfillment_method,
  });

  return {
    order: {
      order_number: request.order_number,
      customer_name: request.customer_name,
      customer_id: input.customerId,
      /*
       * table_id stays empty on purpose: a database trigger opens a table
       * session whenever it is set, and the session already exists here, so
       * setting it would collide with the one-active-session-per-table rule.
       */
      table_number: isDineIn ? (input.table?.table_number ?? null) : null,
      table_id: null,
      table_session_id: isDineIn ? request.table_session_id : null,
      order_source: "qr",
      order_type: request.order_type,
      fulfillment_method: request.fulfillment_method,
      pickup_code: isDineIn ? null : input.pickupCode,
      status: "new",
      subtotal: totals.subtotal,
      tax: totals.tax,
      discount: 0,
      total: totals.total,
      payment_method: "QRIS",
      // The customer confirms the QRIS payment in the menu before this
      // request is sent, so an order that arrives here is already paid.
      payment_status: "paid",
      notes: request.notes,
    },
    items: input.pricedItems.map((item) => ({
      ...item,
      kitchen_status: input.kitchenStatusByProduct.get(item.product_id) ?? "pending",
    })),
    totals,
  };
}
