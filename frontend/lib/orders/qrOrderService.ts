/*
 * The tests run this file straight on Node, so modules used at runtime are
 * imported with their .ts extension. Types are erased and need none.
 */
import type { BookkeepingFinancialSettings } from "../services/bookkeeping/bookkeepingTypes";
import {
  assembleQrOrder,
  type AssembledQrOrder,
  type QrOrderItemInsert,
  type QrOrderInsert,
  type QrOrderTableContext,
} from "./qrOrderAssembly.ts";
import {
  getBundleLineName,
  priceQrOrderItems,
  type QrOrderPricingCatalog,
} from "./qrOrderPricing.ts";
import { createPickupCode } from "./pickupCode.ts";
import type { QrOrderRequestValue } from "./qrOrderRequest";
import {
  createQrOrderWithItems,
  qrOrderScope,
  type ExistingQrOrderRecord,
  type QrOrderItemFacts,
  type QrOrderRecord,
} from "./qrOrderSubmission.ts";
import type { KitchenRoutingStatus } from "./stationRouting";

/*
 * Places a customer QR order from a request that already passed
 * parseQrOrderRequest.
 *
 * The order of the steps is the safety net: the table and its session are
 * checked before anything is priced, pricing happens before anything is
 * written, and the rows that get written come from assembleQrOrder alone.
 */

export const RESCAN_TABLE_MESSAGE =
  "Your table session has expired. Please scan the table QR code again.";

/*
 * Orders one table may place inside the window, counted across all of its
 * sessions: a session can be ended and started again, the table cannot. The QR
 * code of a table can be photographed, so this is what keeps one table from
 * filling the kitchen with orders.
 */
export const SESSION_ORDER_LIMIT = { maxOrders: 10, windowMs: 10 * 60_000 } as const;

/*
 * The customer pays in the menu before the order is sent. An order that costs
 * something else by the time it arrives is not the order they paid for, so it
 * is refused and they are told what it costs now.
 */
export const TOTAL_CHANGED_MESSAGE =
  "The price changed while you were paying. Please check your order and pay again.";

/** What an order costs now, line by line, in the order the lines were sent. */
export type QrOrderPricingQuote = {
  items: { product_id: string; quantity: number; unit_price: number }[];
  subtotal: number;
  service_charge: number;
  tax: number;
  total: number;
};

/**
 * A saved order with what it costs. An order that was sent again is only
 * identified, never read back in full, so it carries no totals.
 */
export type PlacedQrOrder = QrOrderRecord & {
  totals: { subtotal: number; tax: number; total: number } | null;
};

export type QrOrderStoreTable = {
  id: string;
  table_number: string;
  is_active: boolean | null;
};

export type QrOrderStoreTableSession = {
  id: string;
  table_id: string;
  ended_at: string | null;
};

export type QrOrderCatalogData = {
  catalog: QrOrderPricingCatalog;
  kitchenStatusByProduct: ReadonlyMap<string, KitchenRoutingStatus>;
};

/** Everything this flow needs from the database. The API route supplies it. */
export type QrOrderStore = {
  findTableByQrToken(tableToken: string): Promise<QrOrderStoreTable | null>;
  findTableSession(sessionId: string): Promise<QrOrderStoreTableSession | null>;
  /** Orders placed from one table since `since`, an ISO instant, across all of its sessions. */
  countTableOrdersSince(tableId: string, since: string): Promise<number>;
  loadCatalog(includeBundles: boolean, today: string): Promise<QrOrderCatalogData>;
  loadFinancialSettings(): Promise<BookkeepingFinancialSettings>;
  findByOrderNumber(orderNumber: string): Promise<ExistingQrOrderRecord | null>;
  /** The items saved with an order. */
  findOrderItems(orderId: string): Promise<QrOrderItemFacts[]>;
  createOrder(order: QrOrderInsert): Promise<QrOrderRecord>;
  insertItems(orderId: string, items: QrOrderItemInsert[]): Promise<void>;
  deleteOrder(orderId: string): Promise<void>;
  /** Adds one order to the table session's running total. */
  addSessionOrder(sessionId: string, orderId: string, total: number): Promise<void>;
};

export type QrOrderPlacementDependencies = {
  /** The customer id behind a signed token, or null when the token does not verify. */
  verifyCustomerToken(token: string): Promise<string | null>;
  /** Makes the pickup code of a takeaway order. */
  generatePickupCode?: () => string;
  /** The time the order is placed at. It picks today's bundles and the table's order window. */
  now?: Date;
};

/** An order the flow refuses, with the message and status the customer should see. */
export class QrOrderRejection extends Error {
  readonly status: number;

  /** Names the refusal for the page when the page acts on it. */
  readonly code: string | undefined;

  /** What the order costs now. Sent with `total_changed`. */
  readonly pricing: QrOrderPricingQuote | undefined;

  constructor(
    message: string,
    status: number,
    options?: { cause?: unknown; code?: string; pricing?: QrOrderPricingQuote },
  ) {
    super(message, options);
    this.name = "QrOrderRejection";
    this.status = status;
    this.code = options?.code;
    this.pricing = options?.pricing;
  }
}

type ResolvedTable = QrOrderTableContext & { session_id: string };

/** What the order costs now, for the customer to see when the price changed under them. */
function pricingQuote(assembled: AssembledQrOrder): QrOrderPricingQuote {
  return {
    items: assembled.items.map((item) => ({
      product_id: item.product_id,
      quantity: item.quantity,
      unit_price: item.base_price,
    })),
    subtotal: assembled.totals.subtotal,
    service_charge: assembled.totals.serviceCharge,
    tax: assembled.totals.tax,
    total: assembled.totals.total,
  };
}

/**
 * A dine-in order is tied to the table whose QR code was scanned: the token
 * has to resolve to an active table, and the session to that same table.
 */
async function resolveOrderTable(
  store: QrOrderStore,
  value: QrOrderRequestValue,
): Promise<ResolvedTable | null> {
  if (value.order_type !== "Dine in") return null;

  const tableToken = value.table_token;
  const sessionId = value.table_session_id;
  if (!tableToken || !sessionId) throw new QrOrderRejection(RESCAN_TABLE_MESSAGE, 409);

  const table = await store.findTableByQrToken(tableToken);
  if (!table) throw new QrOrderRejection(RESCAN_TABLE_MESSAGE, 409);
  if (table.is_active !== true) {
    throw new QrOrderRejection(
      "This table is currently unavailable. Please ask staff for help.",
      409,
    );
  }

  const session = await store.findTableSession(sessionId);
  if (!session || session.ended_at || session.table_id !== table.id) {
    throw new QrOrderRejection(RESCAN_TABLE_MESSAGE, 409);
  }

  return { id: table.id, table_number: table.table_number, session_id: session.id };
}

export async function placeQrOrder(
  store: QrOrderStore,
  value: QrOrderRequestValue,
  dependencies: QrOrderPlacementDependencies,
): Promise<PlacedQrOrder> {
  const now = dependencies.now ?? new Date();
  const table = await resolveOrderTable(store, value);

  const needsBundles = value.items.some((line) => getBundleLineName(line.variants) !== null);
  const { catalog, kitchenStatusByProduct } = await store.loadCatalog(
    needsBundles,
    now.toISOString().slice(0, 10),
  );

  const priced = priceQrOrderItems(value.items, catalog);
  if (!priced.ok) {
    throw new QrOrderRejection(
      "Some items could not be priced. Please refresh the menu and try again.",
      422,
      { cause: priced.reason },
    );
  }

  const [settings, customerId] = await Promise.all([
    store.loadFinancialSettings(),
    value.customer_token ? dependencies.verifyCustomerToken(value.customer_token) : null,
  ]);

  const assembled = assembleQrOrder({
    request: value,
    pricedItems: priced.items,
    settings,
    table,
    pickupCode:
      value.order_type === "Take Away" ? (dependencies.generatePickupCode ?? createPickupCode)() : null,
    customerId,
    kitchenStatusByProduct,
  });

  // Set only by the createOrder this flow asked for: an order that was sent
  // again, or that a twin request saved first, is handed back without it.
  const saved = { order: null as QrOrderRecord | null };

  const order = await createQrOrderWithItems(
    {
      findByOrderNumber: (orderNumber) => store.findByOrderNumber(orderNumber),
      findOrderItems: (orderId) => store.findOrderItems(orderId),
      createOrder: async (record) => {
        saved.order = await store.createOrder(record);
        return saved.order;
      },
      insertItems: (orderId, items) => store.insertItems(orderId, items),
      deleteOrder: (orderId) => store.deleteOrder(orderId),
    },
    {
      orderNumber: assembled.order.order_number,
      customerName: assembled.order.customer_name,
      scope: qrOrderScope(assembled.order),
      order: assembled.order,
      items: assembled.items,
      /*
       * An order that is sent again is handed back before this runs, so the
       * checks below never turn an order that is already saved into a second
       * one.
       */
      beforeCreate: async () => {
        if (value.expected_total !== null && value.expected_total !== assembled.totals.total) {
          throw new QrOrderRejection(TOTAL_CHANGED_MESSAGE, 409, {
            code: "total_changed",
            pricing: pricingQuote(assembled),
          });
        }

        if (!table) return;

        const since = new Date(now.getTime() - SESSION_ORDER_LIMIT.windowMs).toISOString();
        const recentOrders = await store.countTableOrdersSince(table.id, since);

        if (recentOrders >= SESSION_ORDER_LIMIT.maxOrders) {
          throw new QrOrderRejection(
            "This table has placed many orders in a short time. Please ask staff for help.",
            429,
          );
        }
      },
    },
  );

  // The order is paid and saved by now. The session total is bookkeeping, so
  // when it cannot be updated the customer still gets the order.
  if (assembled.order.table_session_id) {
    try {
      await store.addSessionOrder(
        assembled.order.table_session_id,
        order.id,
        assembled.order.total,
      );
    } catch (error) {
      console.warn("QR order saved but the table session total was not updated:", error);
    }
  }

  return saved.order
    ? {
        ...order,
        totals: {
          subtotal: assembled.order.subtotal,
          tax: assembled.order.tax,
          total: assembled.order.total,
        },
      }
    : { ...order, totals: null };
}
