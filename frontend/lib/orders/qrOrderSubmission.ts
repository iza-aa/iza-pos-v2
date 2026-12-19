export type QrOrderRecord = {
  id: string;
  order_number: string;
  pickup_code: string | null;
};

export type ExistingQrOrderRecord = QrOrderRecord & {
  /** The table session or signed-in customer the order was placed from. */
  scope: string | null;
  customer_name: string;
};

/** What a saved item has to share with the line it was written from. */
export type QrOrderItemFacts = {
  product_id: string;
  quantity: number;
};

export type QrOrderSubmissionDependencies<TOrder, TItem> = {
  findByOrderNumber: (orderNumber: string) => Promise<ExistingQrOrderRecord | null>;
  /** The items saved with an order. */
  findOrderItems: (orderId: string) => Promise<QrOrderItemFacts[]>;
  createOrder: (order: TOrder) => Promise<QrOrderRecord>;
  insertItems: (orderId: string, items: TItem[]) => Promise<void>;
  deleteOrder: (orderId: string) => Promise<void>;
};

export type QrOrderSubmissionInput<TOrder, TItem> = {
  orderNumber: string;
  customerName: string;
  /** Where the order is being placed from, as qrOrderScope describes it. */
  scope: string | null;
  order: TOrder;
  items: TItem[];
  /** Runs once the number is known to be free, right before anything is written. */
  beforeCreate?: () => Promise<void>;
};

/**
 * Who an order belongs to: the table session it was placed from, else the
 * signed-in customer. A takeaway order from a guest belongs to nobody.
 */
export function qrOrderScope(order: {
  table_session_id: string | null;
  customer_id: string | null;
}): string | null {
  if (order.table_session_id) return `session:${order.table_session_id}`;
  return order.customer_id ? `customer:${order.customer_id}` : null;
}

/** Thrown when the order number is already used by another order. */
export class QrOrderNumberTakenError extends Error {
  constructor() {
    super("This order number is already in use.");
    this.name = "QrOrderNumberTakenError";
  }
}

export class QrOrderSubmissionError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "QrOrderSubmissionError";
  }
}

const describeItem = (item: QrOrderItemFacts): string =>
  JSON.stringify([item.product_id, item.quantity]);

/**
 * Whether two lists of items are the same lines in the same quantities. Prices
 * are left out: they are the server's, read again on every request, so an
 * order sent again after a price changed is still the order that was saved,
 * at the price it was saved with.
 */
function sameItems(saved: QrOrderItemFacts[], sent: QrOrderItemFacts[]): boolean {
  // An order without items was never completed, so it is nobody's order.
  if (saved.length === 0 || saved.length !== sent.length) return false;

  const described = (items: QrOrderItemFacts[]) => JSON.stringify(items.map(describeItem).sort());
  return described(saved) === described(sent);
}

/**
 * The order already saved under this number when it is this order sent again,
 * null when the number is free, and a refusal when the number belongs to
 * another order.
 */
async function findRepeatedOrder<TOrder, TItem extends QrOrderItemFacts>(
  dependencies: QrOrderSubmissionDependencies<TOrder, TItem>,
  input: QrOrderSubmissionInput<TOrder, TItem>,
): Promise<QrOrderRecord | null> {
  const existingOrder = await dependencies.findByOrderNumber(input.orderNumber);
  if (!existingOrder) return null;

  /*
   * A number that is taken never deletes or replaces the order that holds it.
   * That order is handed back only when this is the same order sent again,
   * which is how a retried payment confirmation is recognised: it comes from
   * the same table session or signed-in customer, or, for a guest's takeaway
   * order, under the same name. What it says has to match line for line, so a
   * different order cannot take a used number's place.
   */
  const sentFromSamePlace = input.scope !== null && existingOrder.scope === input.scope;
  const sameGuestOrder =
    input.scope === null &&
    existingOrder.scope === null &&
    existingOrder.customer_name === input.customerName;

  if (!sentFromSamePlace && !sameGuestOrder) throw new QrOrderNumberTakenError();

  if (!sameItems(await dependencies.findOrderItems(existingOrder.id), input.items)) {
    throw new QrOrderNumberTakenError();
  }

  return existingOrder;
}

export async function createQrOrderWithItems<TOrder, TItem extends QrOrderItemFacts>(
  dependencies: QrOrderSubmissionDependencies<TOrder, TItem>,
  input: QrOrderSubmissionInput<TOrder, TItem>,
): Promise<QrOrderRecord> {
  const repeatedOrder = await findRepeatedOrder(dependencies, input);
  if (repeatedOrder) return repeatedOrder;

  await input.beforeCreate?.();

  let createdOrder: QrOrderRecord;

  try {
    createdOrder = await dependencies.createOrder(input.order);
  } catch (error) {
    // Two requests that both found the number free: the database lets one in.
    if (error instanceof QrOrderNumberTakenError) {
      const racedOrder = await findRepeatedOrder(dependencies, input);
      if (racedOrder) return racedOrder;
    }

    throw error;
  }

  try {
    await dependencies.insertItems(createdOrder.id, input.items);
  } catch (error) {
    try {
      await dependencies.deleteOrder(createdOrder.id);
    } catch (cleanupError) {
      throw new QrOrderSubmissionError(
        "The QR order could not be completed and its partial data could not be removed.",
        { cause: cleanupError },
      );
    }

    throw new QrOrderSubmissionError(
      "The QR order could not be completed. No order was created.",
      { cause: error },
    );
  }

  return createdOrder;
}
