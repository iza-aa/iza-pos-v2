import { NextResponse } from "next/server";
import { verifySupabaseJwt } from "@/lib/auth/supabaseJwt";
import { isTableQrValue } from "@/lib/customer/tableQr.js";
import type { QrOrderItemInsert, QrOrderInsert } from "@/lib/orders/qrOrderAssembly";
import type {
  QrOrderPricingBundle,
  QrOrderPricingBundleItem,
  QrOrderPricingProduct,
  QrOrderPricingProductVariantGroup,
  QrOrderPricingVariantGroup,
  QrOrderPricingVariantOption,
} from "@/lib/orders/qrOrderPricing";
import { parseQrOrderRequest } from "@/lib/orders/qrOrderRequest";
import {
  placeQrOrder,
  QrOrderRejection,
  type QrOrderCatalogData,
  type QrOrderStore,
  type QrOrderStoreTable,
  type QrOrderStoreTableSession,
} from "@/lib/orders/qrOrderService";
import {
  QrOrderNumberTakenError,
  QrOrderSubmissionError,
  qrOrderScope,
  type ExistingQrOrderRecord,
  type QrOrderItemFacts,
  type QrOrderRecord,
} from "@/lib/orders/qrOrderSubmission";
import {
  getKitchenStatusForPreparationStation,
  getProductPreparationStation,
  type KitchenRoutingStatus,
  type ProductWithPreparationCategory,
} from "@/lib/orders/stationRouting";
import {
  mapFinancialSettingsRow,
  type FinancialSettingsRow,
} from "@/lib/services/bookkeeping/financialSettings";
import { createAdminClient } from "@/lib/supabase/admin";
import { readJsonBody } from "@/lib/security/requestBody";
import {
  checkRequestRateLimit,
  createRateLimitStore,
  getClientIp,
  type RateLimitStore,
} from "@/lib/security/requestRateLimit";

/*
 * Creates an order the customer paid through the QRIS flow in the menu.
 *
 * The browser only says what the customer chose. Prices, the table and the
 * customer identity are decided by placeQrOrder, which never sees anything
 * the browser claimed about them.
 */

const RATE_LIMIT_POLICY = { limit: 30, windowMs: 60_000 };
const MAX_BODY_BYTES = 64 * 1024;
/** How often the table session's running total is read again when another order changed it first. */
const SESSION_STATS_ATTEMPTS = 3;

type SupabaseClient = ReturnType<typeof createAdminClient>;

type ProductRow = QrOrderPricingProduct &
  ProductWithPreparationCategory & {
    category: { name: string | null; preparation_station: string | null } | null;
  };

type ExistingOrderRow = {
  id: string;
  order_number: string;
  pickup_code: string | null;
  table_session_id: string | null;
  customer_id: string | null;
  customer_name: string;
};

type SessionStatsRow = {
  order_ids: string[] | null;
  total_orders: number | null;
  total_revenue: number | string | null;
};

type GlobalWithQrOrderRateLimit = typeof globalThis & {
  qrOrderRateLimitStore?: RateLimitStore;
};

// Kept on globalThis so a hot reload does not reset the counters.
function getRateLimitStore(): RateLimitStore {
  const globalScope = globalThis as GlobalWithQrOrderRateLimit;
  globalScope.qrOrderRateLimitStore ??= createRateLimitStore();

  return globalScope.qrOrderRateLimitStore;
}

function errorResponse(error: string, status: number, code?: string) {
  return NextResponse.json({ success: false, error, code }, { status });
}

async function loadCatalog(
  supabase: SupabaseClient,
  includeBundles: boolean,
  today: string,
): Promise<QrOrderCatalogData> {
  const [productsResult, productGroupsResult, groupsResult, optionsResult] = await Promise.all([
    supabase
      .from("products")
      .select("id, name, price, available, has_variants, category:categories(name, preparation_station)"),
    supabase.from("product_variant_groups").select("product_id, variant_group_id"),
    supabase.from("variant_groups").select("id, name, type, is_required"),
    supabase
      .from("variant_options")
      .select("id, name, variant_group_id, price_modifier"),
  ]);

  const loadError =
    productsResult.error ?? productGroupsResult.error ?? groupsResult.error ?? optionsResult.error;
  if (loadError) throw loadError;

  let bundles: QrOrderPricingBundle[] = [];
  let bundleItems: QrOrderPricingBundleItem[] = [];

  if (includeBundles) {
    const [bundlesResult, bundleItemsResult] = await Promise.all([
      supabase
        .from("menu_bundles")
        .select("id, name, bundle_price, starts_at, ends_at")
        .eq("is_active", true),
      supabase.from("menu_bundle_items").select("bundle_id, product_id, quantity, sort_order"),
    ]);

    const bundleError = bundlesResult.error ?? bundleItemsResult.error;
    if (bundleError) throw bundleError;

    bundles = (bundlesResult.data ?? []) as QrOrderPricingBundle[];
    bundleItems = (bundleItemsResult.data ?? []) as QrOrderPricingBundleItem[];
  }

  const products = (productsResult.data ?? []) as ProductRow[];
  const kitchenStatusByProduct = new Map<string, KitchenRoutingStatus>();
  for (const product of products) {
    kitchenStatusByProduct.set(
      product.id,
      getKitchenStatusForPreparationStation(getProductPreparationStation(product)),
    );
  }

  return {
    catalog: {
      products,
      productVariantGroups: (productGroupsResult.data ??
        []) as QrOrderPricingProductVariantGroup[],
      variantGroups: (groupsResult.data ?? []) as QrOrderPricingVariantGroup[],
      variantOptions: (optionsResult.data ?? []) as QrOrderPricingVariantOption[],
      bundles,
      bundleItems,
      today,
    },
    kitchenStatusByProduct,
  };
}

function createSupabaseQrOrderStore(supabase: SupabaseClient): QrOrderStore {
  return {
    async findTableByQrToken(tableToken) {
      // The token is validated to be qr_<hex> or a UUID before it is used, so
      // it cannot carry LIKE wildcards of its own.
      if (!isTableQrValue(tableToken)) throw new TypeError("Invalid table QR token.");

      const { data, error } = await supabase
        .from("tables")
        .select("id, table_number, is_active")
        .like("qr_code_url", `%/customer/table/${tableToken}`)
        .maybeSingle();

      if (error) throw error;
      return data as QrOrderStoreTable | null;
    },

    async findTableSession(sessionId) {
      const { data, error } = await supabase
        .from("table_sessions")
        .select("id, table_id, ended_at")
        .eq("id", sessionId)
        .maybeSingle();

      if (error) throw error;
      return data as QrOrderStoreTableSession | null;
    },

    async countTableOrdersSince(tableId, since) {
      // The table's sessions are read first: counting their orders in one go
      // would need a link between the two tables the schema may not have.
      const { data: sessions, error: sessionError } = await supabase
        .from("table_sessions")
        .select("id")
        .eq("table_id", tableId)
        .or(`ended_at.is.null,ended_at.gte.${since}`);

      if (sessionError) throw sessionError;

      const sessionIds = (sessions ?? []).map((session) => session.id);
      if (sessionIds.length === 0) return 0;

      const { count, error } = await supabase
        .from("orders")
        .select("id", { count: "exact", head: true })
        .in("table_session_id", sessionIds)
        .gte("created_at", since);

      if (error) throw error;
      return count ?? 0;
    },

    async loadCatalog(includeBundles, today) {
      return loadCatalog(supabase, includeBundles, today);
    },

    async loadFinancialSettings() {
      const { data, error } = await supabase
        .from("bookkeeping_financial_settings")
        .select(
          "tax_enabled, tax_label, tax_rate, service_charge_enabled, service_charge_rate, prices_include_tax, updated_at",
        )
        .eq("id", "global")
        .maybeSingle();

      // A failed read must not silently become "no tax, no service charge" on
      // a real order, so it fails the request instead of falling back.
      if (error) throw error;

      return mapFinancialSettingsRow(data as FinancialSettingsRow | null);
    },

    async findByOrderNumber(orderNumber) {
      const { data, error } = await supabase
        .from("orders")
        .select("id, order_number, pickup_code, table_session_id, customer_id, customer_name")
        .eq("order_number", orderNumber)
        .maybeSingle();

      if (error) throw error;
      if (!data) return null;

      const row = data as ExistingOrderRow;
      return {
        id: row.id,
        order_number: row.order_number,
        pickup_code: row.pickup_code,
        customer_name: row.customer_name,
        scope: qrOrderScope({
          table_session_id: row.table_session_id,
          customer_id: row.customer_id,
        }),
      } satisfies ExistingQrOrderRecord;
    },

    async findOrderItems(orderId) {
      const { data, error } = await supabase
        .from("order_items")
        .select("product_id, quantity, base_price, total_price")
        .eq("order_id", orderId);

      if (error) throw error;
      return (data ?? []) as QrOrderItemFacts[];
    },

    async createOrder(order: QrOrderInsert) {
      const { data, error } = await supabase
        .from("orders")
        .insert(order)
        .select("id, order_number, pickup_code")
        .single();

      if (error) {
        // Two requests that both found the number free: the database lets one in.
        if (error.code === "23505") throw new QrOrderNumberTakenError();
        throw error;
      }
      return data as QrOrderRecord;
    },

    async insertItems(orderId, items: QrOrderItemInsert[]) {
      const { error } = await supabase
        .from("order_items")
        .insert(items.map((item) => ({ ...item, order_id: orderId })));
      if (error) throw error;
    },

    async deleteOrder(orderId) {
      const { error: itemError } = await supabase
        .from("order_items")
        .delete()
        .eq("order_id", orderId);
      if (itemError) throw itemError;

      const { error: orderError } = await supabase.from("orders").delete().eq("id", orderId);
      if (orderError) throw orderError;
    },

    async addSessionOrder(sessionId, orderId, total) {
      for (let attempt = 1; attempt <= SESSION_STATS_ATTEMPTS; attempt += 1) {
        const { data, error } = await supabase
          .from("table_sessions")
          .select("order_ids, total_orders, total_revenue")
          .eq("id", sessionId)
          .maybeSingle();

        if (error) throw error;
        if (!data) return;

        // An order that is already in the list is a retried confirmation: its
        // total must not be counted twice.
        const row = data as SessionStatsRow;
        const orderIds = row.order_ids ?? [];
        if (orderIds.includes(orderId)) return;

        /*
         * The update only lands while total_orders is still what was read, so
         * two orders placed at once are both counted; when it does not land,
         * the row is read again.
         */
        const readOrders = row.total_orders;
        const update = supabase
          .from("table_sessions")
          .update({
            order_ids: [...orderIds, orderId],
            total_orders: (readOrders ?? 0) + 1,
            total_revenue: Number(row.total_revenue ?? 0) + total,
          })
          .eq("id", sessionId);
        const { data: updated, error: updateError } = await (
          readOrders === null ? update.is("total_orders", null) : update.eq("total_orders", readOrders)
        ).select("id");

        if (updateError) throw updateError;
        if (updated && updated.length > 0) return;
      }

      console.warn("QR order saved but the table session total kept changing and was not updated.");
    },
  };
}

export async function POST(request: Request) {
  try {
    const origin = request.headers.get("origin");
    if (origin && origin !== new URL(request.url).origin) {
      return errorResponse("Cross-site request rejected.", 403);
    }

    // With no address to count for there is no bucket to fill. One shared
    // bucket for every such request would let anyone lock every customer out.
    const clientIp = getClientIp(request);
    if (clientIp) {
      const rateLimit = checkRequestRateLimit(getRateLimitStore(), clientIp, RATE_LIMIT_POLICY);
      if (!rateLimit.ok) {
        return NextResponse.json(
          { success: false, error: "Too many orders too quickly. Please try again shortly." },
          { status: 429, headers: { "Retry-After": String(rateLimit.retryAfterSeconds) } },
        );
      }
    }

    const body = await readJsonBody(request, MAX_BODY_BYTES);
    if (!body.ok) {
      return errorResponse(
        body.reason === "too_large" ? "Order is too large to process." : "Invalid QR order data.",
        body.reason === "too_large" ? 413 : 400,
      );
    }

    const parsed = parseQrOrderRequest(body.body);
    if (!parsed.ok) return errorResponse(parsed.error, parsed.status);

    const order = await placeQrOrder(createSupabaseQrOrderStore(createAdminClient()), parsed.value, {
      verifyCustomerToken: async (token) => (await verifySupabaseJwt(token, "customer"))?.sub ?? null,
    });

    return NextResponse.json({ success: true, order });
  } catch (error) {
    if (error instanceof QrOrderRejection) {
      if (error.cause) console.warn("QR order rejected:", error.cause);
      return errorResponse(error.message, error.status);
    }

    if (error instanceof QrOrderNumberTakenError) {
      return errorResponse(
        "This order could not be started. Please try again.",
        409,
        "order_number_taken",
      );
    }

    if (error instanceof QrOrderSubmissionError) {
      console.error("QR order submission failed:", error.cause);
      return errorResponse(error.message, 422);
    }

    console.error("QR order API error:", error);
    return errorResponse("Failed to create QR order. Please try again.", 500);
  }
}
