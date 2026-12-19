import assert from "node:assert/strict";
import test from "node:test";

import { customerTextProblem, parseQrOrderRequest, readCustomerText } from "../lib/orders/qrOrderRequest.ts";

const TABLE_TOKEN = "qr_9c4b6f2af7424cae8ce44c6a3554c81d";
const SESSION_ID = "5b0d8f2e-6b1f-4a3e-9c2d-7f1e0d9c8b7a";

function dineInOrder(overrides: Record<string, unknown> = {}) {
  return {
    order: {
      order_number: "QR-1734600000000",
      customer_name: "Budi",
      order_type: "Dine in",
      fulfillment_method: "table_service",
      pickup_code: null,
      notes: "less sugar",
      table_session_id: SESSION_ID,
      table_token: TABLE_TOKEN,
      // Sent by older pages; the server must not rely on any of these.
      customer_id: "someone-else",
      table_number: "99",
      subtotal: 1,
      tax: 0,
      total: 1,
      payment_status: "paid",
    },
    items: [{ product_id: "p-coffee", quantity: 1, base_price: 1, variants: null }],
    ...overrides,
  };
}

test("accepts a dine-in order and keeps only the fields the server uses", () => {
  const result = parseQrOrderRequest(dineInOrder());

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.value, {
    order_number: "QR-1734600000000",
    customer_name: "Budi",
    order_type: "Dine in",
    fulfillment_method: "table_service",
    notes: "less sugar",
    table_token: TABLE_TOKEN,
    table_session_id: SESSION_ID,
    customer_token: null,
    items: [{ product_id: "p-coffee", quantity: 1, variants: null }],
    expected_total: null,
  });
});

test("keeps the total the customer saw, from the body or from the order", () => {
  // A page that sends it lets the server stop an order whose price changed
  // after the customer paid; an older page sends none.
  const inBody = parseQrOrderRequest({ ...dineInOrder(), expected_total: 55000 });
  const inOrder = parseQrOrderRequest({
    ...dineInOrder(),
    order: { ...dineInOrder().order, expected_total: 55000 },
  });

  assert.equal(inBody.ok && inBody.value.expected_total, 55000);
  assert.equal(inOrder.ok && inOrder.value.expected_total, 55000);
  assert.equal(parseQrOrderRequest({ ...dineInOrder(), expected_total: null }).ok, true);
});

test("rejects an expected total that is not an amount of money", () => {
  // It is only compared, never charged. Still, a total that is text, a
  // fraction, or out of range is not a total the customer saw: every total is
  // whole rupiah.
  for (const expected_total of ["55000", 55000.5, -1, Number.POSITIVE_INFINITY, Number.NaN, {}]) {
    assert.equal(parseQrOrderRequest({ ...dineInOrder(), expected_total }).ok, false);
  }
});

test("rejects a dine-in order that carries no table QR token", () => {
  const order = dineInOrder().order as Record<string, unknown>;
  delete order.table_token;

  const result = parseQrOrderRequest({ ...dineInOrder(), order });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.status, 422);
  assert.match(result.error, /scan the table QR code/i);
});

test("rejects a dine-in order without a table session", () => {
  const order = { ...dineInOrder().order, table_session_id: "not-a-session" };

  const result = parseQrOrderRequest({ ...dineInOrder(), order });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.status, 422);
});

test("accepts a takeaway order without table fields and drops the pickup code it sends", () => {
  const result = parseQrOrderRequest({
    order: {
      order_number: "TA-1734600000000",
      customer_name: "Budi",
      order_type: "Take Away",
      fulfillment_method: "counter_pickup",
      pickup_code: "TA-460000123",
      notes: null,
    },
    items: [{ product_id: "p-coffee", quantity: 1, base_price: 25000, variants: null }],
    customer_token: "a.b.c",
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.table_token, null);
  assert.equal(result.value.table_session_id, null);
  // The server makes the pickup code, so whatever the browser sends is not kept.
  assert.equal("pickup_code" in result.value, false);
  assert.equal(result.value.customer_token, "a.b.c");
});

test("reads notes that show nothing as no notes", () => {
  // Notes that cannot be shown as typed are refused, but nothing can be
  // misread in notes that show nothing, invisible characters included.
  const withNotes = (notes: string) =>
    parseQrOrderRequest({
      order: {
        order_number: "TA-1734600000000",
        customer_name: "Budi",
        order_type: "Take Away",
        fulfillment_method: "counter_pickup",
        notes,
      },
      items: [{ product_id: "p-coffee", quantity: 1 }],
    });

  for (const notes of ["   ", " \n\t ", "\u200D", " \u200B ", "\u0301", "\u3164"]) {
    const result = withNotes(notes);
    assert.equal(result.ok, true, JSON.stringify(notes));
    if (result.ok) assert.equal(result.value.notes, null);
  }
});

test("refuses a name or notes with characters that change how the text shows", () => {
  // Staff read these off a screen. A reversed run, a zero-width space or a
  // broken character lets a name or a note read differently from what is there.
  const withName = (customer_name: string) =>
    parseQrOrderRequest({ ...dineInOrder(), order: { ...dineInOrder().order, customer_name } });
  const withNotes = (notes: string) =>
    parseQrOrderRequest({ ...dineInOrder(), order: { ...dineInOrder().order, notes } });

  assert.equal(withName("Bu\u202Edi").ok, false);
  assert.equal(withName("Bu\u200Bdi").ok, false);
  assert.equal(withName("Bu\uFEFFdi").ok, false);
  assert.equal(withName("Bu\uD800di").ok, false);
  assert.equal(withName("Bu\tdi").ok, false);
  assert.equal(withName("Bu\u00ADdi").ok, false);
  assert.equal(withName("Bu\u034Fdi").ok, false);
  assert.equal(withNotes("no \u2066ice\u2069").ok, false);
  assert.equal(withNotes("no \uDFFFice").ok, false);
});

test("refuses a name that shows nothing", () => {
  // Joiners and combining marks are invisible on their own, and these fillers
  // are invisible always. A name made only of them would be a blank line on
  // the staff's screen.
  const withName = (customer_name: string) =>
    parseQrOrderRequest({ ...dineInOrder(), order: { ...dineInOrder().order, customer_name } });

  for (const customer_name of [
    "\u200D",
    " \u200C ",
    "\u200C\u200C\u200C",
    "\u0300\u0300",
    "\u3164",
    "\u115F",
    "\u1160",
    "\uFFA0",
    "\u2800",
    " \u200D\u3164\u0301 ",
  ]) {
    assert.equal(withName(customer_name).ok, false, JSON.stringify(customer_name));
  }

  // Next to text that shows something they stay, as typed.
  const kept = withName("\u200CBudi\u200D");
  assert.equal(kept.ok, true);
  if (!kept.ok) return;
  assert.equal(kept.value.customer_name, "\u200CBudi\u200D");
});

test("keeps line breaks in notes, joined scripts and emoji in a name", () => {
  // The two joiners are how some scripts and emoji sequences are written.
  const result = parseQrOrderRequest({
    ...dineInOrder(),
    order: {
      ...dineInOrder().order,
      customer_name: "Budi \u{1F469}\u200D\u{1F4BB}",
      notes: "less sugar\n\tno ice\r\nthanks",
    },
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.customer_name, "Budi \u{1F469}\u200D\u{1F4BB}");
  assert.equal(result.value.notes, "less sugar\n\tno ice\r\nthanks");
});

test("keeps a name typed as a letter and its accent as the composed letter", () => {
  const result = parseQrOrderRequest({
    ...dineInOrder(),
    order: { ...dineInOrder().order, customer_name: "Budi\u0301" },
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.customer_name, "Bud\u00ED");
});

test("reads a customer's text the way the order carries it", () => {
  // The page reads the name and the notes before the customer pays, with the
  // same reading as the server, so that nothing is refused after payment.
  assert.deepEqual(readCustomerText("  Budi  ", 120, false), { text: "Budi", refused: null });
  assert.deepEqual(readCustomerText("Budi\u0301", 120, false), { text: "Bud\u00ED", refused: null });
  assert.deepEqual(readCustomerText("\u200CBudi\u200D", 120, false), { text: "\u200CBudi\u200D", refused: null });
  assert.deepEqual(readCustomerText("less sugar\nno ice", 1000, true), { text: "less sugar\nno ice", refused: null });
});

test("reads a text that shows nothing as empty, whatever it is made of", () => {
  // Nothing can be misread in a text that shows nothing, so it is not refused:
  // a name is missing, notes are none.
  for (const text of ["", "   ", " \n\t ", "\u200D", " \u200B ", "\u0301", "\u3164", " \u202E "]) {
    assert.deepEqual(readCustomerText(text, 120, false), { text: null, refused: null }, JSON.stringify(text));
  }
});

test("names the two reasons the server refuses a name or notes", () => {
  assert.deepEqual(readCustomerText("Bu\u200Bdi", 120, false), { text: null, refused: "cannot be shown" });
  assert.deepEqual(readCustomerText("Budi\tSantoso", 120, false), { text: null, refused: "cannot be shown" });
  assert.deepEqual(readCustomerText("no \u2066ice", 1000, true), { text: null, refused: "cannot be shown" });
  assert.deepEqual(readCustomerText("x".repeat(121), 120, false), { text: null, refused: "too long" });
  assert.deepEqual(readCustomerText("x".repeat(120), 120, false), { text: "x".repeat(120), refused: null });
  assert.deepEqual(readCustomerText("x".repeat(1001), 1000, true), { text: null, refused: "too long" });
});

test("stops before payment exactly what the server refuses because of the name or the notes", () => {
  const takeaway = (customer_name: string, notes: string) =>
    parseQrOrderRequest({
      order: {
        order_number: "TA-1734600000000",
        customer_name,
        order_type: "Take Away",
        fulfillment_method: "counter_pickup",
        notes,
      },
      items: [{ product_id: "p-coffee", quantity: 1 }],
    });

  const cases: Array<[string, string]> = [
    ["Budi", "less sugar"],
    ["Budi", ""],
    ["Budi", " \u200B "],
    ["Budi \u200C\u200D", "no \u2066ice"],
    ["Bu\u200Bdi", ""],
    ["Budi", "no \u00ADice"],
    ["", ""],
    [" \u200D ", ""],
    ["x".repeat(120), "x".repeat(1000)],
    ["x".repeat(121), ""],
    ["Budi", "x".repeat(1001)],
  ];

  for (const [customer_name, notes] of cases) {
    const sent = JSON.stringify([customer_name, notes]);

    assert.equal(customerTextProblem(customer_name, notes, true) === null, takeaway(customer_name, notes).ok, sent);
  }

  // Each reason, and what an order without a visible name gets.
  assert.equal(customerTextProblem("", "", true), "no name");
  assert.equal(customerTextProblem(" \u200D ", "", true), "no name");
  assert.equal(customerTextProblem("Bu\u200Bdi", "", false), "cannot be shown");
  assert.equal(customerTextProblem("Budi", "no \u2066ice", false), "cannot be shown");
  assert.equal(customerTextProblem("x".repeat(121), "", false), "too long");
  assert.equal(customerTextProblem("Budi", "x".repeat(1001), false), "too long");
  // At a table the order carries a made-up name instead.
  assert.equal(customerTextProblem(" \u200D ", " \u200B ", false), null);

  // A refused name comes back without a text, like a missing one. It is still
  // reported as refused: the page keeps its pay button on for it, so that the
  // customer is told what is wrong instead of meeting a button that stays off.
  assert.equal(customerTextProblem("Bu\u200Bdi", "", true), "cannot be shown");
  assert.equal(customerTextProblem("x".repeat(121), "", true), "too long");
  assert.equal(customerTextProblem("", "no \u2066ice", true), "cannot be shown");
  // A text that is too long is named first, whichever of the two it is.
  assert.equal(customerTextProblem("Bu\u200Bdi", "x".repeat(1001), true), "too long");
  assert.equal(customerTextProblem("x".repeat(121), "no \u2066ice", true), "too long");
});

test("rejects an order number whose prefix does not match the order type", () => {
  const result = parseQrOrderRequest({
    ...dineInOrder(),
    order: { ...dineInOrder().order, order_number: "TA-1734600000000" },
  });

  assert.equal(result.ok, false);
});

test("rejects an order type and fulfillment method that do not belong together", () => {
  const result = parseQrOrderRequest({
    ...dineInOrder(),
    order: { ...dineInOrder().order, fulfillment_method: "counter_pickup" },
  });

  assert.equal(result.ok, false);
});

test("rejects a malformed order number and keeps nothing of a free-text pickup code", () => {
  const badNumber = parseQrOrderRequest({
    ...dineInOrder(),
    order: { ...dineInOrder().order, order_number: "QR-1'; DROP TABLE orders;--" },
  });
  const freeTextPickup = parseQrOrderRequest({
    order: {
      order_number: "TA-1734600000000",
      customer_name: "Budi",
      order_type: "Take Away",
      fulfillment_method: "counter_pickup",
      pickup_code: "anything",
    },
    items: [{ product_id: "p-coffee", quantity: 1 }],
  });

  assert.equal(badNumber.ok, false);
  assert.equal(freeTextPickup.ok, true);
});

test("rejects an empty order, too many lines and a quantity that is not a positive integer", () => {
  const empty = parseQrOrderRequest({ ...dineInOrder(), items: [] });
  const tooMany = parseQrOrderRequest({
    ...dineInOrder(),
    items: Array.from({ length: 31 }, (_, index) => ({ product_id: `p-${index}`, quantity: 1 })),
  });
  const fractional = parseQrOrderRequest({
    ...dineInOrder(),
    items: [{ product_id: "p-coffee", quantity: 1.5 }],
  });
  const tooManyOfOne = parseQrOrderRequest({
    ...dineInOrder(),
    items: [{ product_id: "p-coffee", quantity: 51 }],
  });

  assert.equal(empty.ok, false);
  assert.equal(tooMany.ok, false);
  assert.equal(fractional.ok, false);
  assert.equal(tooManyOfOne.ok, false);
});

test("rejects a body that is not an order", () => {
  assert.equal(parseQrOrderRequest(null).ok, false);
  assert.equal(parseQrOrderRequest("order").ok, false);
  assert.equal(parseQrOrderRequest({ order: dineInOrder().order }).ok, false);
});

test("rejects a line that carries more options than a product can have", () => {
  const variants = Array.from({ length: 21 }, (_, index) => ({ optionId: `o-${index}` }));
  const items = [{ product_id: "p-latte", quantity: 1, variants }];

  assert.equal(parseQrOrderRequest(dineInOrder({ items })).ok, false);
});
