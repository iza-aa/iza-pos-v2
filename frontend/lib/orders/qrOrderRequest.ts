import { isTableQrValue } from "../customer/tableQr.js";

/*
 * Shape check for a customer QR order.
 *
 * Anything about money or identity that the browser used to decide (subtotal,
 * tax, total, customer_id, table number, pickup code) is dropped here. Prices
 * come from qrOrderPricing, the table from the QR token, the customer from a
 * signed token and the pickup code from the server.
 */

export const QR_ORDER_LIMITS = { maxItems: 30, maxLineQuantity: 50, maxVariantsPerLine: 20 } as const;

const ORDER_NUMBER_PATTERN = /^(QR|TA)-\d{10,13}$/;
const SESSION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_CUSTOMER_TOKEN_LENGTH = 4096;

export type QrOrderRequestItem = {
  product_id: string;
  quantity: number;
  variants: unknown[] | null;
};

export type QrOrderRequestValue = {
  order_number: string;
  customer_name: string;
  order_type: "Dine in" | "Take Away";
  fulfillment_method: "table_service" | "counter_pickup";
  notes: string | null;
  table_token: string | null;
  table_session_id: string | null;
  customer_token: string | null;
  items: QrOrderRequestItem[];
};

export type QrOrderRequestResult =
  | { ok: true; value: QrOrderRequestValue }
  | { ok: false; error: string; status: 400 | 422 };

type QrOrderRequestFailure = Extract<QrOrderRequestResult, { ok: false }>;

const INVALID_ORDER: QrOrderRequestFailure = { ok: false, error: "Invalid QR order data.", status: 400 };
const RESCAN_TABLE: QrOrderRequestFailure = {
  ok: false,
  error: "Your table session has expired. Please scan the table QR code again.",
  status: 422,
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const trimmedString = (value: unknown, maxLength: number): string | null => {
  if (typeof value !== "string") return null;

  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= maxLength ? trimmed : null;
};

/** Reads a field from the top level of the body or, for older pages, from the order object. */
const readField = (body: Record<string, unknown>, order: Record<string, unknown>, key: string): unknown =>
  body[key] !== undefined ? body[key] : order[key];

function parseItems(value: unknown): QrOrderRequestItem[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > QR_ORDER_LIMITS.maxItems) {
    return null;
  }

  const items: QrOrderRequestItem[] = [];

  for (const entry of value) {
    if (!isRecord(entry)) return null;

    const productId = trimmedString(entry.product_id, 100);
    const quantity = entry.quantity;
    const variants =
      entry.variants === undefined || entry.variants === null ? null : entry.variants;

    if (
      !productId ||
      typeof quantity !== "number" ||
      !Number.isInteger(quantity) ||
      quantity <= 0 ||
      quantity > QR_ORDER_LIMITS.maxLineQuantity ||
      (variants !== null &&
        (!Array.isArray(variants) || variants.length > QR_ORDER_LIMITS.maxVariantsPerLine))
    ) {
      return null;
    }

    items.push({ product_id: productId, quantity, variants: variants as unknown[] | null });
  }

  return items;
}

export function parseQrOrderRequest(body: unknown): QrOrderRequestResult {
  if (!isRecord(body)) return INVALID_ORDER;

  const order = body.order;

  if (!isRecord(order)) return INVALID_ORDER;

  const orderNumber = trimmedString(order.order_number, 32);
  const customerName = trimmedString(order.customer_name, 120);
  const orderType = order.order_type;
  const fulfillmentMethod = order.fulfillment_method;
  const items = parseItems(body.items);

  if (!orderNumber || !ORDER_NUMBER_PATTERN.test(orderNumber) || !customerName || !items) {
    return INVALID_ORDER;
  }

  const isDineIn = orderType === "Dine in" && fulfillmentMethod === "table_service";
  const isTakeAway = orderType === "Take Away" && fulfillmentMethod === "counter_pickup";

  if (!isDineIn && !isTakeAway) return INVALID_ORDER;
  if (!orderNumber.startsWith(isDineIn ? "QR-" : "TA-")) return INVALID_ORDER;

  let notes: string | null = null;

  if (typeof order.notes === "string" && order.notes.trim() !== "") {
    notes = trimmedString(order.notes, 1000);

    // Notes that are too long are refused; notes that are only spaces are none.
    if (!notes) return INVALID_ORDER;
  } else if (order.notes !== undefined && order.notes !== null && typeof order.notes !== "string") {
    return INVALID_ORDER;
  }

  const tableToken = readField(body, order, "table_token");
  const tableSessionId = readField(body, order, "table_session_id");
  const customerToken = readField(body, order, "customer_token");

  if (
    customerToken !== undefined &&
    customerToken !== null &&
    (typeof customerToken !== "string" || customerToken.length > MAX_CUSTOMER_TOKEN_LENGTH)
  ) {
    return INVALID_ORDER;
  }

  if (isDineIn) {
    const token = typeof tableToken === "string" ? tableToken.trim() : "";
    const sessionId = typeof tableSessionId === "string" ? tableSessionId.trim() : "";

    if (!isTableQrValue(token)) {
      return { ...RESCAN_TABLE, error: "Please scan the table QR code again." };
    }
    if (!SESSION_ID_PATTERN.test(sessionId)) return RESCAN_TABLE;

    return {
      ok: true,
      value: {
        order_number: orderNumber,
        customer_name: customerName,
        order_type: "Dine in",
        fulfillment_method: "table_service",
        notes,
        table_token: token,
        table_session_id: sessionId,
        customer_token: (customerToken as string | null) ?? null,
        items,
      },
    };
  }

  return {
    ok: true,
    value: {
      order_number: orderNumber,
      customer_name: customerName,
      order_type: "Take Away",
      fulfillment_method: "counter_pickup",
      notes,
      table_token: null,
      table_session_id: null,
      customer_token: (customerToken as string | null) ?? null,
      items,
    },
  };
}
