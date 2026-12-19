"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { supabase } from "@/lib/config/supabaseClient";
import { ArrowLeftIcon } from "@heroicons/react/24/outline";
import QRISPayment from "@/app/components/customer/menu/checkout/QRISPayment";
import CheckoutCartItem from "@/app/components/customer/menu/checkout/CheckoutCartItem";
import { sendOrderNotification } from "@/app/actions/notifyAction";
import { broadcastNewOrder } from "@/lib/services/orders/orderRealtime";
import OrderSummary from "@/app/components/customer/menu/checkout/OrderSummary";
import LoadingScreen from "@/app/components/customer/LoadingScreen";
import {
  type CustomerTableSession,
  clearCustomerTableSession,
  getStoredCustomerTableToken,
  validateStoredCustomerTableSession,
} from "@/lib/customer/customerSession";
import {
  getStoredCustomerAccount,
  refreshStoredCustomerToken,
} from "@/lib/customer/customerAccount";
import { changeCartQuantity } from "@/lib/customer/cartQuantity";
import { QR_ORDER_LIMITS } from "@/lib/orders/qrOrderRequest";
import {
  calculateOrderFinancialTotals,
  defaultFinancialSettings,
} from "@/lib/services/bookkeeping/financialSettings";
import { recordOrderInventoryUsageWithBatches } from "@/lib/services/inventory/inventoryBatchService";
import type { BookkeepingFinancialSettings } from "@/lib/services/bookkeeping/bookkeepingTypes";
import { showError, showWarning } from "@/lib/services/errorHandling";
import {
  getKitchenStatusForPreparationStation,
  getProductPreparationStation,
  type PreparationStation,
} from "@/lib/orders/stationRouting";

interface CartItem {
  id: string;
  productId: string;
  name: string;
  price: number;
  quantity: number;
  image: string;
  variants?: unknown[];
}

interface StoredCartItem {
  id?: unknown;
  productId?: unknown;
  name?: unknown;
  price?: unknown;
  quantity?: unknown;
  image?: unknown;
  variants?: unknown;
}

interface CreatedOrder {
  id: string;
  order_number: string;
  pickup_code: string | null;
}

interface QrOrderPayload {
  order_number: string;
  customer_name: string;
  customer_id: string | null;
  table_number: string | null;
  table_id: null;
  table_session_id: string | null;
  order_source: "qr";
  order_type: "Dine in" | "Take Away";
  fulfillment_method: "table_service" | "counter_pickup";
  status: "new";
  subtotal: number;
  tax: number;
  discount: number;
  total: number;
  payment_method: "QRIS";
  payment_status: "paid";
  notes: string | null;
}

interface QrOrderItemPayload {
  product_id: string;
  product_name: string;
  quantity: number;
  base_price: number;
  variants: unknown[] | null;
  total_price: number;
  kitchen_status: KitchenStatus;
}

interface ProductCategory {
  name: string | null;
  preparation_station?: PreparationStation | string | null;
}

interface ProductLookupRow {
  id: string;
  category?: ProductCategory | ProductCategory[] | null;
  categories?: ProductCategory | ProductCategory[] | null;
}

type OrderMode = "dine_in" | "takeaway";
type KitchenStatus = "pending" | "not_required";

/** A refusal from the order API, with the status and code it answered with. */
class QrOrderRequestError extends Error {
  status: number;
  code: string | undefined;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "QrOrderRequestError";
    this.status = status;
    this.code = code;
  }
}

function normalizeVariantForInventoryUsage(variant: unknown) {
  if (!variant || typeof variant !== "object") {
    return {};
  }

  const record = variant as { option_id?: unknown; optionId?: unknown };

  return {
    option_id: typeof record.option_id === "string" ? record.option_id : undefined,
    optionId: typeof record.optionId === "string" ? record.optionId : undefined,
  };
}

function normalizeCartItem(item: StoredCartItem): CartItem | null {
  if (
    typeof item.id !== "string" ||
    typeof item.productId !== "string" ||
    typeof item.name !== "string" ||
    typeof item.price !== "number" ||
    typeof item.quantity !== "number"
  ) {
    return null;
  }

  return {
    id: item.id,
    productId: item.productId,
    name: item.name,
    price: item.price,
    quantity: item.quantity,
    image: typeof item.image === "string" ? item.image : "",
    variants: Array.isArray(item.variants) ? item.variants : undefined,
  };
}

function parseStoredCart(value: string | null): CartItem[] {
  if (!value) {
    return [];
  }

  try {
    const parsed = JSON.parse(value) as unknown;

    if (!Array.isArray(parsed)) {
      return [];
    }

    return parsed
      .map((item) => normalizeCartItem(item as StoredCartItem))
      .filter((item): item is CartItem => item !== null);
  } catch {
    localStorage.removeItem("customer_cart");
    return [];
  }
}

function createFallbackCustomerName(
  mode: OrderMode,
  tableSession: CustomerTableSession | null,
): string {
  if (mode === "dine_in") {
    return `Guest ${tableSession?.table_number ?? "Table"}`;
  }

  return "Guest Take Away";
}

function getCategoryRelation(
  category: ProductCategory | ProductCategory[] | null | undefined,
): ProductCategory | null {
  if (Array.isArray(category)) {
    return category[0] ?? null;
  }

  return category ?? null;
}

function getKitchenStatusForCartItem(
  product: ProductLookupRow | undefined,
): KitchenStatus {
  const preparationStation = getProductPreparationStation({
    categories: getCategoryRelation(product?.category ?? product?.categories),
  });

  return getKitchenStatusForPreparationStation(preparationStation);
}

export default function CustomerCheckoutPage() {
  const router = useRouter();

  const [cart, setCart] = useState<CartItem[]>([]);
  const [tableSession, setTableSession] = useState<CustomerTableSession | null>(null);
  const [customerName, setCustomerName] = useState("");
  const [notes, setNotes] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [initializing, setInitializing] = useState(true);
  const [showQRISPayment, setShowQRISPayment] = useState(false);
  const [pendingOrderNumber, setPendingOrderNumber] = useState("");
  // Read at once, before the page has rendered isSubmitting: a second press
  // of the payment confirmation must not send the order a second time.
  const submittingOrder = useRef(false);
  const [financialSettings, setFinancialSettings] =
    useState<BookkeepingFinancialSettings>(defaultFinancialSettings);

  const orderMode: OrderMode = tableSession ? "dine_in" : "takeaway";
  const isTakeaway = orderMode === "takeaway";
  const isDineIn = orderMode === "dine_in";
  const fulfillmentMethod = isDineIn ? "table_service" : "counter_pickup";

  useEffect(() => {
    let isMounted = true;

    const initializeCheckout = async () => {
      const storedCart = parseStoredCart(localStorage.getItem("customer_cart"));
      const validSession = await validateStoredCustomerTableSession();
      const account = getStoredCustomerAccount();
      const savedName = localStorage.getItem("customer_name");

      if (!isMounted) {
        return;
      }

      if (storedCart.length === 0) {
        router.replace("/customer/menu");
        return;
      }

      setTableSession(validSession);
      setCart(storedCart);

      if (savedName || account?.name) {
        setCustomerName(savedName ?? account?.name ?? "");
      }

      setTimeout(() => setInitializing(false), 200);
    };

    void initializeCheckout();

    return () => {
      isMounted = false;
    };
  }, [router]);

  useEffect(() => {
    let isMounted = true;

    const loadFinancialSettings = async () => {
      try {
        const response = await fetch("/api/bookkeeping/financial-settings", {
          cache: "no-store",
        });
        const result = (await response.json().catch(() => ({}))) as {
          settings?: BookkeepingFinancialSettings;
        };

        if (isMounted && result.settings) {
          setFinancialSettings(result.settings);
        }
      } catch (error) {
        console.warn("Failed to load financial settings, using defaults:", error);
      }
    };

    void loadFinancialSettings();

    return () => {
      isMounted = false;
    };
  }, []);

  const updateQuantity = (itemId: string, change: number) => {
    // A bundle line moves by whole sets, so the bundle price keeps applying.
    const updatedCart = changeCartQuantity(
      cart,
      itemId,
      change > 0 ? 1 : -1,
      QR_ORDER_LIMITS.maxLineQuantity,
    );

    if (updatedCart === cart) {
      return;
    }

    setCart(updatedCart);

    if (updatedCart.length > 0) {
      localStorage.setItem("customer_cart", JSON.stringify(updatedCart));
    } else {
      localStorage.removeItem("customer_cart");
      router.replace("/customer/menu");
    }
  };

  const financialTotals = useMemo(
    () => calculateOrderFinancialTotals(
      cart.reduce((sum, item) => sum + item.price * item.quantity, 0),
      financialSettings,
      {
        orderType: isDineIn ? "Dine in" : "Take Away",
        fulfillmentMethod,
      },
    ),
    [cart, financialSettings, fulfillmentMethod, isDineIn],
  );

  const canSubmit = useMemo(() => {
    if (isSubmitting || cart.length === 0) {
      return false;
    }

    if (isTakeaway && !customerName.trim()) {
      return false;
    }

    return true;
  }, [cart.length, customerName, isSubmitting, isTakeaway]);

  const fetchProductLookup = async (productIds: string[]): Promise<ProductLookupRow[]> => {
    const { data, error } = await supabase
      .from("products")
      .select("id, category:categories(name, preparation_station)")
      .in("id", productIds);

    if (error) {
      console.warn("Product lookup failed. Falling back to kitchen routing.", error);
      return [];
    }

    return (data ?? []) as ProductLookupRow[];
  };

  const createOrderPayload = (
    orderNumber: string,
    cleanCustomerName: string,
    totals: {
      subtotal: number;
      serviceCharge: number;
      tax: number;
      total: number;
    },
  ): QrOrderPayload => {
    const account = getStoredCustomerAccount();
    const baseOrderPayload: QrOrderPayload = {
      order_number: orderNumber,
      customer_name: cleanCustomerName,
      customer_id: account?.id ?? null,
      table_number: tableSession?.table_number ?? null,

      /*
       * Penting:
       * Jangan kirim table_id dari checkout QR.
       * Di database kamu ada trigger/function yang kemungkinan membuat table_session
       * ketika orders.table_id terisi. Karena active session sudah dibuat saat scan QR,
       * trigger itu bisa bentrok dengan unique constraint:
       * table_sessions_one_active_per_table_idx.
       *
       * table_session_id tetap disimpan supaya order masih terhubung ke sesi meja.
       */
      table_id: null,
      table_session_id: tableSession?.session_id ?? null,

      order_source: "qr",
      order_type: isDineIn ? "Dine in" : "Take Away",
      fulfillment_method: fulfillmentMethod,
      status: "new",
      subtotal: totals.subtotal,
      tax: totals.tax,
      discount: 0,
      total: totals.total,
      payment_method: "QRIS",
      // Order is only created once the customer confirms payment (see
      // handlePaymentConfirmed), so it's always already paid by this point.
      payment_status: "paid",
      notes: notes.trim() || null,
    };

    return baseOrderPayload;
  };

  const submitOrderWithItems = async (
    order: QrOrderPayload,
    items: QrOrderItemPayload[],
  ): Promise<CreatedOrder> => {
    const response = await fetch("/api/customer/qr-order", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      /*
       * The server prices the order from the catalog and ignores the totals
       * and ids in `order`. What it needs from the browser is proof: the QR
       * token of the table for a dine-in order, and the signed customer token
       * when the customer is logged in.
       */
      body: JSON.stringify({
        order,
        items,
        table_token: isDineIn ? getStoredCustomerTableToken() : null,
        customer_token: getStoredCustomerAccount()?.supabase_token ?? null,
      }),
    });
    const result = (await response.json().catch(() => ({}))) as {
      success?: boolean;
      error?: string;
      code?: string;
      order?: CreatedOrder;
    };

    if (!response.ok || !result.success || !result.order) {
      throw new QrOrderRequestError(
        result.error || "Failed to create QR order.",
        response.status,
        result.code,
      );
    }

    return result.order;
  };

  const placeOrder = async () => {
    if (cart.length === 0) {
      showError("Your cart is empty");
      return;
    }

    if (isTakeaway && !customerName.trim()) {
      showError("Please enter your name for takeaway order");
      return;
    }

    // Everything the order API refuses is caught here, before the customer pays.
    if (cart.length > QR_ORDER_LIMITS.maxItems) {
      showError(
        `Your cart has too many lines (at most ${QR_ORDER_LIMITS.maxItems}). Please remove some items.`,
      );
      return;
    }

    if (customerName.trim().length > 120 || notes.trim().length > 1000) {
      showError("Your name or notes are too long. Please shorten them.");
      return;
    }

    if (isDineIn && !getStoredCustomerTableToken()) {
      // A table session started before the QR token was stored cannot be
      // matched to its table, so the customer has to scan again.
      clearCustomerTableSession();
      showError("Please scan the table QR code again to order.");
      router.push("/customer");
      return;
    }

    // A signed-in customer whose token ran out would be saved as a guest.
    if (getStoredCustomerAccount() && !(await refreshStoredCustomerToken())) {
      showError("Your sign-in could not be renewed. Please sign in again before ordering.");
      return;
    }

    // No order is created here. It's only inserted once the customer
    // actually confirms payment in handlePaymentConfirmed below — otherwise
    // an abandoned/incomplete QRIS payment would still show up as a live
    // order to staff and kitchen. The pickup code of a takeaway order is
    // made by the server when it saves the order.
    const orderNumberPrefix = isDineIn ? "QR" : "TA";
    const orderNumber = `${orderNumberPrefix}-${Date.now()}`;

    setPendingOrderNumber(orderNumber);
    setShowQRISPayment(true);
  };

  const handlePaymentConfirmed = async () => {
    if (submittingOrder.current) return;
    submittingOrder.current = true;
    setIsSubmitting(true);

    try {
      /*
       * The customer can sit on the QRIS screen for minutes, so a sign-in
       * renewed before the payment can run out again. The order is paid for
       * by now, so when it cannot be renewed the order still goes out, as a
       * guest's.
       */
      if (getStoredCustomerAccount() && !(await refreshStoredCustomerToken())) {
        showWarning(
          "Your sign-in ran out, so this order is placed as a guest order. Sign in again after ordering.",
        );
      }

      const cleanCustomerName =
        customerName.trim() || createFallbackCustomerName(orderMode, tableSession);

      const productIds = cart.map((item) => item.productId);
      const productLookup = await fetchProductLookup(productIds);

      const orderItems: QrOrderItemPayload[] = cart.map((item) => {
        const product = productLookup.find((productItem) => productItem.id === item.productId);
        const kitchenStatus = getKitchenStatusForCartItem(product);

        return {
          product_id: item.productId,
          product_name: item.name,
          quantity: item.quantity,
          base_price: item.price,
          variants: item.variants ?? null,
          total_price: item.price * item.quantity,
          kitchen_status: kitchenStatus,
        };
      });

      const submitOrder = (orderNumber: string): Promise<CreatedOrder> =>
        submitOrderWithItems(createOrderPayload(orderNumber, cleanCustomerName, financialTotals), orderItems);

      // The order number is made here, so two orders can rarely ask for the
      // same one. The API answers with a code, and the order is sent again
      // under a fresh number.
      const createdOrder = await submitOrder(pendingOrderNumber).catch(
        async (error: unknown) => {
          if (!(error instanceof QrOrderRequestError) || error.code !== "order_number_taken") {
            throw error;
          }

          return submitOrder(`${pendingOrderNumber.split("-")[0]}-${Date.now()}`);
        },
      );

      broadcastNewOrder(createdOrder.id);

      // Trigger Web Push to Cashiers
      await sendOrderNotification(createdOrder.id, createdOrder.order_number, ["cashier", "owner", "manager"]);

      // Trigger Web Push to Kitchen
      await sendOrderNotification(createdOrder.id, createdOrder.order_number, ["kitchen", "owner", "manager"]);

      try {
        const inventoryUsageResult = await recordOrderInventoryUsageWithBatches({
          orderId: createdOrder.id,
          orderNumber: createdOrder.order_number,
          items: cart.map((item) => ({
            productId: item.productId,
            productName: item.name,
            quantity: item.quantity,
            variants: (item.variants || []).map(normalizeVariantForInventoryUsage),
          })),
          performedBy: null,
          performedByName: customerName.trim() || "Customer QR",
        });

        if (!inventoryUsageResult.batchEnabled) {
          console.warn("Inventory batch tracking skipped because batch SQL is not enabled.");
        }
      } catch (inventoryError) {
        console.warn("Failed to record inventory usage for QR order:", inventoryError);
      }

      if (customerName.trim()) {
        localStorage.setItem("customer_name", customerName.trim());
      }

      localStorage.setItem("current_order_id", createdOrder.id);

      // The pickup code comes from the server with the saved order.
      const pickupCode = createdOrder.pickup_code;

      if (pickupCode) {
        localStorage.setItem("current_pickup_code", pickupCode);
      }

      localStorage.removeItem("customer_cart");

      if (pickupCode) {
        router.push(`/customer/track?code=${encodeURIComponent(pickupCode)}`);
        return;
      }

      router.push("/customer/track");
    } catch (error) {
      console.error("Payment confirmation error:", JSON.stringify(error, null, 2), error);
      // A refusal says what to do (scan again, an item changed). Only a failure
      // of the server or the network gets the generic message.
      showError(
        error instanceof QrOrderRequestError && error.status < 500
          ? error.message
          : "Failed to confirm payment. Please try again.",
      );
      setIsSubmitting(false);
      // After a saved order the page only navigates away, so the guard stays
      // on: there is nothing left to submit.
      submittingOrder.current = false;
      throw error;
    }
  };

  if (initializing) {
    return <LoadingScreen title="Loading Checkout..." subtitle="Preparing your order" />;
  }

  return (
    <div className="min-h-screen bg-gray-50 pb-[calc(7rem+env(safe-area-inset-bottom))]">
      <div className="bg-white border-b border-gray-200 sticky top-0 z-10">
        <div className="px-4 py-4 flex items-center gap-3">
          <button
            type="button"
            onClick={() => router.back()}
            className="p-2 hover:bg-gray-100 rounded-lg transition"
          >
            <ArrowLeftIcon className="w-5 h-5 text-gray-600" />
          </button>
          <h1 className="text-xl font-bold text-gray-900">Checkout</h1>
        </div>
      </div>

      <div className="px-4 py-4">
        <div className="bg-white rounded-lg p-4 mb-4 border border-gray-200">
          <h2 className="text-sm font-semibold text-gray-600 mb-2">Order Type</h2>

          {isDineIn ? (
            <div className="flex items-center gap-2">
              <span className="px-3 py-1.5 bg-gray-900 text-white text-sm font-bold rounded-lg">
                {tableSession?.table_number}
              </span>
              <span className="text-sm text-gray-600">
                {tableSession?.floor_name || "Dine-in order"}
              </span>
            </div>
          ) : (
            <div className="text-sm text-gray-700">
              Take away order. Name is required for pickup.
            </div>
          )}
        </div>

        <div className="bg-white rounded-lg p-4 mb-4 border border-gray-200">
          <label className="block text-sm font-semibold text-gray-600 mb-2">
            {isTakeaway ? "Your Name" : "Your Name (Optional)"}
          </label>
          <input
            type="text"
            value={customerName}
            maxLength={120}
            onChange={(event) => setCustomerName(event.target.value)}
            placeholder={isTakeaway ? "Required for pickup" : "Optional"}
            className="w-full px-4 py-2.5 border border-gray-300 rounded-lg focus:ring-2 focus:ring-gray-900 focus:border-transparent"
          />
        </div>

        <div className="bg-white rounded-lg p-4 mb-4 border border-gray-200">
          <h2 className="text-sm font-semibold text-gray-600 mb-3">Order Items</h2>
          <div className="space-y-3">
            {cart.map((item) => (
              <CheckoutCartItem
                key={item.id}
                item={item}
                onUpdateQuantity={updateQuantity}
                disabled={isSubmitting}
              />
            ))}
          </div>
        </div>

        <div className="bg-white rounded-lg p-4 mb-4 border border-gray-200">
          <label className="block text-sm font-semibold text-gray-600 mb-2">
            Special Notes (Optional)
          </label>
          <textarea
            value={notes}
            maxLength={1000}
            onChange={(event) => setNotes(event.target.value)}
            placeholder="Any special requests?"
            rows={3}
            className="w-full px-4 py-2.5 border border-gray-300 rounded-lg focus:ring-2 focus:ring-gray-900 focus:border-transparent resize-none"
          />
        </div>

        <OrderSummary
          subtotal={financialTotals.subtotal}
          serviceCharge={financialTotals.serviceCharge}
          tax={financialTotals.tax}
          taxLabel={financialSettings.taxLabel}
          total={financialTotals.total}
        />
      </div>

      <div className="fixed bottom-0 left-0 right-0 z-40 border-t border-gray-200 bg-white p-4 pb-[calc(1rem+env(safe-area-inset-bottom))]">
        <button
          type="button"
          onClick={placeOrder}
          disabled={!canSubmit}
          className="w-full py-3.5 bg-gray-900 text-white rounded-lg font-semibold hover:bg-gray-800 transition disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {isSubmitting ? "Creating Order..." : "Proceed to Payment"}
        </button>
      </div>

      {showQRISPayment && (
        <QRISPayment
          orderNumber={pendingOrderNumber}
          totalAmount={financialTotals.total}
          onPaymentConfirmed={handlePaymentConfirmed}
          onCancel={() => setShowQRISPayment(false)}
        />
      )}
    </div>
  );
}
