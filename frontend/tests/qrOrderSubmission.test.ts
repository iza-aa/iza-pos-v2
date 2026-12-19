import assert from "node:assert/strict";
import test from "node:test";

import {
  createQrOrderWithItems,
  QrOrderNumberTakenError,
  qrOrderScope,
  type ExistingQrOrderRecord,
  type QrOrderSubmissionDependencies,
} from "../lib/orders/qrOrderSubmission.ts";

type Order = { total: number };
type Item = { product_id: string; quantity: number; base_price: number; total_price: number };
type Dependencies = QrOrderSubmissionDependencies<Order, Item>;

const espresso: Item = { product_id: "product-1", quantity: 1, base_price: 25000, total_price: 25000 };

const threeItems: Item[] = [
  espresso,
  { product_id: "product-2", quantity: 1, base_price: 20000, total_price: 20000 },
  { product_id: "product-3", quantity: 1, base_price: 15000, total_price: 15000 },
];

const saved = (overrides: Partial<ExistingQrOrderRecord> = {}): ExistingQrOrderRecord => ({
  id: "order-1",
  order_number: "TA-1",
  pickup_code: "TA-123456789",
  customer_name: "Siti",
  scope: "session:s-1",
  ...overrides,
});

const guestOrder = { orderNumber: "TA-1", customerName: "Siti", scope: null, order: { total: 25000 } };
const sessionOrder = { ...guestOrder, scope: "session:s-1" };

function dependencies(overrides: Partial<Dependencies> = {}): Dependencies & { touched: string[] } {
  const touched: string[] = [];

  return {
    touched,
    findByOrderNumber: async () => null,
    findOrderItems: async () => [],
    createOrder: async () => {
      touched.push("createOrder");
      return { id: "order-1", order_number: "TA-1", pickup_code: "TA-123456789" };
    },
    insertItems: async () => {
      touched.push("insertItems");
    },
    deleteOrder: async () => {
      touched.push("deleteOrder");
    },
    ...overrides,
  };
}

test("removes the order header when inserting its items fails", async () => {
  const deps = dependencies({
    insertItems: async () => {
      throw new Error("order_items insert rejected");
    },
  });

  await assert.rejects(
    createQrOrderWithItems(deps, { ...sessionOrder, items: [espresso] }),
    /could not be completed/i,
  );

  assert.deepEqual(deps.touched, ["createOrder", "deleteOrder"]);
});

test("returns the saved order when it is sent again from its own table session with the same items", async () => {
  const deps = dependencies({
    findByOrderNumber: async () => saved(),
    findOrderItems: async () => threeItems,
  });

  const result = await createQrOrderWithItems(deps, { ...sessionOrder, items: threeItems });

  assert.equal(result.id, "order-1");
  assert.deepEqual(deps.touched, []);
});

test("recognises the saved order when only a price changed since it was saved", async () => {
  // Prices are the server's, read again on every request. The lines and their
  // quantities are what the customer chose, so they are what makes it the
  // same order.
  const deps = dependencies({
    findByOrderNumber: async () => saved(),
    findOrderItems: async () => [{ ...espresso, base_price: 20000, total_price: 20000 }],
  });

  const result = await createQrOrderWithItems(deps, { ...sessionOrder, items: [espresso] });

  assert.equal(result.id, "order-1");
  assert.deepEqual(deps.touched, []);
});

test("refuses a used number when the saved order holds other items, even from its own table session", async () => {
  const withAnotherItem = dependencies({
    findByOrderNumber: async () => saved(),
    findOrderItems: async () => [threeItems[0], threeItems[1], espresso],
  });
  const withAnotherQuantity = dependencies({
    findByOrderNumber: async () => saved(),
    findOrderItems: async () => [{ ...espresso, quantity: 2 }, threeItems[1], threeItems[2]],
  });
  const withNoItems = dependencies({
    findByOrderNumber: async () => saved(),
    findOrderItems: async () => [],
  });

  for (const deps of [withAnotherItem, withAnotherQuantity, withNoItems]) {
    await assert.rejects(
      createQrOrderWithItems(deps, { ...sessionOrder, items: threeItems }),
      QrOrderNumberTakenError,
    );
    assert.deepEqual(deps.touched, []);
  }
});

test("refuses an order number that another table session or customer already used", async () => {
  const anotherSession = dependencies({ findByOrderNumber: async () => saved({ scope: "session:s-9" }) });
  const aCustomer = dependencies({ findByOrderNumber: async () => saved({ scope: "customer:c-1" }) });

  for (const deps of [anotherSession, aCustomer]) {
    await assert.rejects(
      createQrOrderWithItems(deps, { ...sessionOrder, items: threeItems }),
      QrOrderNumberTakenError,
    );
    assert.deepEqual(deps.touched, []);
  }
});

test("returns a guest's own order when it is sent again under the same name with the same items", async () => {
  const deps = dependencies({
    findByOrderNumber: async () => saved({ scope: null }),
    findOrderItems: async () => threeItems.slice(0, 1),
  });

  const result = await createQrOrderWithItems(deps, { ...guestOrder, items: [espresso] });

  assert.equal(result.id, "order-1");
  assert.equal(result.pickup_code, "TA-123456789");
  assert.deepEqual(deps.touched, []);
});

test("keeps a number taken when the guest's request is not the saved order", async () => {
  const anotherName = dependencies({
    findByOrderNumber: async () => saved({ scope: null, customer_name: "Budi" }),
    findOrderItems: async () => [espresso],
  });
  const anotherItem = dependencies({
    findByOrderNumber: async () => saved({ scope: null }),
    findOrderItems: async () => [threeItems[1]],
  });
  const anotherQuantity = dependencies({
    findByOrderNumber: async () => saved({ scope: null }),
    findOrderItems: async () => [{ ...espresso, quantity: 3, total_price: 75000 }],
  });
  const aSessionOrder = dependencies({
    findByOrderNumber: async () => saved({ scope: "session:s-1" }),
    findOrderItems: async () => [espresso],
  });

  for (const deps of [anotherName, anotherItem, anotherQuantity, aSessionOrder]) {
    await assert.rejects(
      createQrOrderWithItems(deps, { ...guestOrder, items: [espresso] }),
      QrOrderNumberTakenError,
    );
    assert.deepEqual(deps.touched, []);
  }
});

test("hands back nothing of a saved guest order when its items cannot be read", async () => {
  const deps = dependencies({
    findByOrderNumber: async () => saved({ scope: null }),
    findOrderItems: async () => {
      throw new Error("order_items select rejected");
    },
  });

  await assert.rejects(createQrOrderWithItems(deps, { ...guestOrder, items: [espresso] }), /order_items/);

  assert.deepEqual(deps.touched, []);
});

test("returns the order another request saved a moment earlier when it is the same order", async () => {
  let savedOrders: ExistingQrOrderRecord | null = null;
  const deps = dependencies({
    findByOrderNumber: async () => savedOrders,
    findOrderItems: async () => [espresso],
    createOrder: async () => {
      // Two requests that both found the number free: the database lets one in.
      deps.touched.push("createOrder");
      savedOrders = saved();
      throw new QrOrderNumberTakenError();
    },
  });

  const result = await createQrOrderWithItems(deps, { ...sessionOrder, items: [espresso] });

  assert.equal(result.id, "order-1");
  assert.deepEqual(deps.touched, ["createOrder"]);
});

test("leaves the number taken when the order saved a moment earlier is a different one", async () => {
  let savedOrders: ExistingQrOrderRecord | null = null;
  const deps = dependencies({
    findByOrderNumber: async () => savedOrders,
    findOrderItems: async () => [threeItems[1]],
    createOrder: async () => {
      deps.touched.push("createOrder");
      savedOrders = saved();
      throw new QrOrderNumberTakenError();
    },
  });

  await assert.rejects(
    createQrOrderWithItems(deps, { ...sessionOrder, items: [espresso] }),
    QrOrderNumberTakenError,
  );

  assert.deepEqual(deps.touched, ["createOrder"]);
});

test("runs what must happen before a new order is written, and only for a new order", async () => {
  const calls: string[] = [];
  const fresh = dependencies({
    findOrderItems: async () => [espresso],
  });
  const beforeCreate = async () => {
    calls.push("beforeCreate");
  };

  await createQrOrderWithItems(fresh, { ...guestOrder, items: [espresso], beforeCreate });
  assert.deepEqual([...calls, ...fresh.touched], ["beforeCreate", "createOrder", "insertItems"]);

  await createQrOrderWithItems(
    dependencies({
      findByOrderNumber: async () => saved({ scope: null }),
      findOrderItems: async () => [espresso],
    }),
    { ...guestOrder, items: [espresso], beforeCreate },
  );
  assert.deepEqual(calls, ["beforeCreate"]);
});

test("writes nothing when what must happen first refuses the order", async () => {
  const deps = dependencies();
  const beforeCreate = async () => {
    throw new Error("too many orders");
  };

  await assert.rejects(
    createQrOrderWithItems(deps, { ...sessionOrder, items: [espresso], beforeCreate }),
    /too many orders/,
  );

  assert.deepEqual(deps.touched, []);
});

test("a dine-in order belongs to its table session, a takeaway order to its signed-in customer", () => {
  assert.equal(qrOrderScope({ table_session_id: "s-1", customer_id: "c-1" }), "session:s-1");
  assert.equal(qrOrderScope({ table_session_id: null, customer_id: "c-1" }), "customer:c-1");
  assert.equal(qrOrderScope({ table_session_id: null, customer_id: null }), null);
});
