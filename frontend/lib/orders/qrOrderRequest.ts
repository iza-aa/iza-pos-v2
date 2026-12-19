import { isTableQrValue } from "../customer/tableQr.js";

/*
 * Shape check for a customer QR order.
 *
 * Anything about money or identity that the browser used to decide (subtotal,
 * tax, total, customer_id, table number, pickup code) is dropped here. Prices
 * come from qrOrderPricing, the table from the QR token, the customer from a
 * signed token and the pickup code from the server. The one amount kept is
 * the total the customer saw, which the order then has to cost.
 */

export const QR_ORDER_LIMITS = {
  maxItems: 30,
  maxLineQuantity: 50,
  maxVariantsPerLine: 20,
  maxNameLength: 120,
  maxNotesLength: 1000,
} as const;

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
  /**
   * The total the customer saw and paid, which the order has to cost. Null when
   * the page sends none: an older page does not.
   */
  expected_total: number | null;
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

/*
 * Characters that change how the text around them shows or hides: format
 * characters (zero-width ones, bidi overrides and isolates, the soft hyphen),
 * the combining grapheme joiner, and the half of a broken surrogate pair. The
 * two joiners (U+200C, U+200D) are format characters too, but they stay,
 * because scripts and emoji sequences are written with them.
 */
const FORMAT_CHARACTER = /[\p{Cf}\u034F\p{Cs}]/u;
const JOINER = /[\u200C\u200D]/g;
const CONTROL_CHARACTER = /\p{Cc}/u;
const CONTROL_CHARACTER_EXCEPT_LINE_BREAKS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/u;

/*
 * Characters that show nothing on their own: format characters, which are
 * not meant to be seen; combining marks, which only sit on a letter; and
 * fillers that are invisible whatever they are next to. A text made only of
 * these and spaces shows nothing.
 */
const NOTHING_TO_SEE = /[\p{Cf}\p{M}\u115F\u1160\u2800\u3164\uFFA0]/gu;

/** Whether nothing of a text can be seen. */
const showsNothing = (text: string): boolean => text.replace(NOTHING_TO_SEE, "").trim().length === 0;

export type CustomerTextResult = {
  /** The text composed and trimmed; null when the text shows nothing or is refused (see `refused`). */
  text: string | null;
  /** Why the server refuses the order because of this text; null when it does not. */
  refused: "cannot be shown" | "too long" | null;
};

/**
 * A customer's text as an order carries it, read one way on both sides: the
 * page reads the name and the notes before the customer pays, and the server
 * reads them when the order arrives. A text that shows nothing is empty,
 * whatever it is made of: a name is then missing, notes are none.
 */
export function readCustomerText(value: string, maxLength: number, lineBreaks: boolean): CustomerTextResult {
  const composed = value.normalize("NFC");
  const trimmed = composed.trim();

  if (showsNothing(trimmed)) return { text: null, refused: null };

  const control = lineBreaks ? CONTROL_CHARACTER_EXCEPT_LINE_BREAKS : CONTROL_CHARACTER;
  if (FORMAT_CHARACTER.test(composed.replace(JOINER, "")) || control.test(composed)) {
    return { text: null, refused: "cannot be shown" };
  }

  return trimmed.length <= maxLength ? { text: trimmed, refused: null } : { text: null, refused: "too long" };
}

/** What stops an order before the customer pays because of its name or its notes. */
export type CustomerTextProblem = "no name" | "too long" | "cannot be shown";

/**
 * What stops the order before the customer pays because of its name or its
 * notes, so that the server never refuses the order after the payment: a
 * takeaway order without a name, or a text the server refuses. Null when
 * nothing does. At a table an order without a name carries a made-up one.
 *
 * The page asks this, and not whether `readCustomerText` returned a text,
 * when it decides whether a name is missing: a refused text comes back
 * without one too.
 */
export function customerTextProblem(
  name: string,
  notes: string,
  needsName: boolean,
): CustomerTextProblem | null {
  const typedName = readCustomerText(name, QR_ORDER_LIMITS.maxNameLength, false);
  const typedNotes = readCustomerText(notes, QR_ORDER_LIMITS.maxNotesLength, true);

  if (typedName.refused === "too long" || typedNotes.refused === "too long") return "too long";
  if (typedName.refused !== null || typedNotes.refused !== null) return "cannot be shown";
  if (needsName && typedName.text === null) return "no name";
  return null;
}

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
  const typedName =
    typeof order.customer_name === "string"
      ? readCustomerText(order.customer_name, QR_ORDER_LIMITS.maxNameLength, false)
      : null;
  // The order needs a name: one that shows something and that is not refused.
  const customerName = typedName && typedName.refused === null ? typedName.text : null;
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

  if (typeof order.notes === "string") {
    const typedNotes = readCustomerText(order.notes, QR_ORDER_LIMITS.maxNotesLength, true);

    // Notes that show nothing are none. Others are refused when they cannot be
    // shown as typed or are too long.
    if (typedNotes.refused !== null) return INVALID_ORDER;
    notes = typedNotes.text;
  } else if (order.notes !== undefined && order.notes !== null) {
    return INVALID_ORDER;
  }

  const tableToken = readField(body, order, "table_token");
  const tableSessionId = readField(body, order, "table_session_id");
  const customerToken = readField(body, order, "customer_token");
  const expectedTotal = readField(body, order, "expected_total");

  if (
    customerToken !== undefined &&
    customerToken !== null &&
    (typeof customerToken !== "string" || customerToken.length > MAX_CUSTOMER_TOKEN_LENGTH)
  ) {
    return INVALID_ORDER;
  }

  // The total is only compared with the order's price, never charged. Still,
  // text, a fraction or a number out of range is not a total the customer saw:
  // every total is whole rupiah.
  if (
    expectedTotal !== undefined &&
    expectedTotal !== null &&
    (typeof expectedTotal !== "number" || !Number.isSafeInteger(expectedTotal) || expectedTotal < 0)
  ) {
    return INVALID_ORDER;
  }

  const expectedTotalValue = typeof expectedTotal === "number" ? expectedTotal : null;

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
        expected_total: expectedTotalValue,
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
      expected_total: expectedTotalValue,
    },
  };
}
