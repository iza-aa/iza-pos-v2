"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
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
  renewalProblemMessage,
  renewStoredCustomerToken,
} from "@/lib/customer/customerAccount";
import {
  customerTextProblem,
  type CustomerTextProblem,
  QR_ORDER_LIMITS,
  readCustomerText,
} from "@/lib/orders/qrOrderRequest";
import {
  afterOrderNumberTaken,
  cartWithChangedQuantity,
  cartWithServerPricing,
  qrOrderShownTotals,
  readQrOrderPricing,
  type QrOrderCart,
  type QrOrderCartLine,
} from "@/lib/orders/qrOrderCart";
import type { QrOrderPricingQuote } from "@/lib/orders/qrOrderService";
import {
  calculateOrderFinancialTotals,
  defaultFinancialSettings,
} from "@/lib/services/bookkeeping/financialSettings";
import { recordOrderInventoryUsageWithBatches } from "@/lib/services/inventory/inventoryBatchService";
import type { BookkeepingFinancialSettings } from "@/lib/services/bookkeeping/bookkeepingTypes";
import { showError, showWarning } from "@/lib/services/errorHandling";

/** One line of the customer's cart, as the menu stores it. */
type CartItem = QrOrderCartLine;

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
  /** What the saved order costs. Left out when the server only identified an order that was sent again. */
  subtotal?: number;
  tax?: number;
  total?: number;
}

/** What the page says about the order. The server reads these and nothing else. */
interface QrOrderPayload {
  order_number: string;
  customer_name: string;
  order_type: "Dine in" | "Take Away";
  fulfillment_method: "table_service" | "counter_pickup";
  table_session_id: string | null;
  notes: string | null;
}

interface QrOrderItemPayload {
  product_id: string;
  quantity: number;
  variants: unknown[] | null;
}

type OrderMode = "dine_in" | "takeaway";

/**
 * A refusal from the order API, with the status and code it answered with, or
 * one the page makes itself for text it refuses before the order is sent.
 */
class QrOrderRequestError extends Error {
  status: number;
  code: string | undefined;
  pricing: QrOrderPricingQuote | undefined;

  constructor(message: string, status: number, code?: string, pricing?: QrOrderPricingQuote) {
    super(message);
    this.name = "QrOrderRequestError";
    this.status = status;
    this.code = code;
    this.pricing = pricing;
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

/** What the page tells the customer about a name or notes that stop the order. */
function customerTextMessage(problem: CustomerTextProblem): string {
  if (problem === "no name") return "Please enter your name for takeaway order";
  if (problem === "too long") return "Your name or notes are too long. Please shorten them.";
  return "Your name or notes contain a character that cannot be shown. Please type them again.";
}

export default function CustomerCheckoutPage() {
  const router = useRouter();

  // The lines of the order, with the server's prices once it has said the
  // order costs something else. Until then the totals the page works out are
  // what the customer sees.
  const [cartState, setCartState] = useState<QrOrderCart>({ items: [], pricing: null });
  const cart = cartState.items;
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
  // How many times in a row the server has said the pending order's number is
  // taken. Two in a row is a number another order holds, which no retry gets past.
  const numberTakenInARow = useRef(0);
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
      setCartState({ items: storedCart, pricing: null });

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
    const updated = cartWithChangedQuantity(cartState, itemId, change > 0 ? 1 : -1);

    // A bundle line moves by whole sets, and a line at its limit stays there.
    if (updated === cartState) {
      return;
    }

    setCartState(updated);

    if (updated.items.length > 0) {
      localStorage.setItem("customer_cart", JSON.stringify(updated.items));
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

  // What the customer is shown and what the order has to cost: the server's
  // totals once it has given them, the page's own before that.
  const shownTotals = useMemo(() => qrOrderShownTotals(cartState, financialTotals), [cartState, financialTotals]);

  const applyServerPricing = (pricing: QrOrderPricingQuote) => {
    // The lines come back in the order they were sent, so each one updates its
    // own line, here and in the cart the menu keeps.
    const updated = cartWithServerPricing(cartState, pricing);

    setCartState(updated);
    localStorage.setItem("customer_cart", JSON.stringify(updated.items));
  };

  const canSubmit = useMemo(() => {
    if (isSubmitting || cart.length === 0) {
      return false;
    }

    // The button waits only for a takeaway order's name. A name or notes the
    // server would refuse leave it on, so that the customer is told what is
    // wrong instead of meeting a button that stays off without a word.
    if (customerTextProblem(customerName, notes, isTakeaway) === "no name") {
      return false;
    }

    return true;
  }, [cart.length, customerName, isSubmitting, isTakeaway, notes]);

  /*
   * Only what the server reads. It decides the rest itself: the signed-in
   * customer from the token below, the table from the QR token, the kitchen
   * routing from the catalog. table_id is never sent: a database trigger
   * opens a table session whenever it is set, and the session the customer
   * scanned already exists (table_sessions_one_active_per_table_idx).
   */
  const createOrderPayload = (orderNumber: string, cleanCustomerName: string): QrOrderPayload => ({
    order_number: orderNumber,
    customer_name: cleanCustomerName,
    order_type: isDineIn ? "Dine in" : "Take Away",
    fulfillment_method: fulfillmentMethod,
    table_session_id: tableSession?.session_id ?? null,
    // Read as the server reads it: notes that show nothing are none.
    notes: readCustomerText(notes, QR_ORDER_LIMITS.maxNotesLength, true).text,
  });

  const submitOrderWithItems = async (
    order: QrOrderPayload,
    items: QrOrderItemPayload[],
  ): Promise<CreatedOrder> => {
    const response = await fetch("/api/customer/qr-order", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      /*
       * The server prices the order from its catalog. expected_total is the
       * total the customer saw on the QRIS screen: the server refuses the
       * order when it does not cost that, and says what it costs instead.
       */
      body: JSON.stringify({
        order,
        items,
        expected_total: shownTotals.total,
        table_token: isDineIn ? getStoredCustomerTableToken() : null,
        customer_token: getStoredCustomerAccount()?.supabase_token ?? null,
      }),
    });
    const result = (await response.json().catch(() => ({}))) as {
      success?: boolean;
      error?: string;
      code?: string;
      pricing?: unknown;
      order?: CreatedOrder;
    };

    if (!response.ok || !result.success || !result.order) {
      throw new QrOrderRequestError(
        result.error || "Failed to create QR order.",
        response.status,
        result.code,
        readQrOrderPricing(result.pricing),
      );
    }

    return result.order;
  };

  const placeOrder = async () => {
    if (cart.length === 0) {
      showError("Your cart is empty");
      return;
    }

    // Everything the order API refuses is caught here, before the customer pays.
    const textProblem = customerTextProblem(customerName, notes, isTakeaway);
    if (textProblem) {
      showError(customerTextMessage(textProblem));
      return;
    }

    if (cart.length > QR_ORDER_LIMITS.maxItems) {
      showError(
        `Your cart has too many lines (at most ${QR_ORDER_LIMITS.maxItems}). Please remove some items.`,
      );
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
    if (getStoredCustomerAccount()) {
      const renewal = await renewStoredCustomerToken();
      if (!renewal.account) {
        showError(renewalProblemMessage(renewal, "before the order"));
        return;
      }
    }

    // No order is created here. It's only inserted once the customer
    // actually confirms payment in handlePaymentConfirmed below — otherwise
    // an abandoned/incomplete QRIS payment would still show up as a live
    // order to staff and kitchen. The pickup code of a takeaway order is
    // made by the server when it saves the order.
    const orderNumberPrefix = isDineIn ? "QR" : "TA";
    const orderNumber = `${orderNumberPrefix}-${Date.now()}`;

    numberTakenInARow.current = 0;
    setPendingOrderNumber(orderNumber);
    setShowQRISPayment(true);
  };

  const handlePaymentConfirmed = async () => {
    if (submittingOrder.current) return;
    submittingOrder.current = true;
    setIsSubmitting(true);

    try {
      /*
       * The fields stay editable until the QRIS screen opens, so the name or
       * the notes can have changed since placeOrder read them. They are read
       * once more, and the order does not go out with text the server refuses.
       */
      const textProblem = customerTextProblem(customerName, notes, isTakeaway);
      if (textProblem) {
        throw new QrOrderRequestError(customerTextMessage(textProblem), 400, "customer_text");
      }

      /*
       * The customer can sit on the QRIS screen for minutes, so a sign-in
       * renewed before the payment can run out again. The order is paid for
       * by now, so when it cannot be renewed the order still goes out, as a
       * guest's.
       */
      if (getStoredCustomerAccount()) {
        const renewal = await renewStoredCustomerToken();
        if (!renewal.account) {
          showWarning(renewalProblemMessage(renewal, "after the payment"));
        }
      }

      // Read as the server reads it: a name that shows nothing is no name, and
      // the order carries a made-up one.
      const typedName = readCustomerText(customerName, QR_ORDER_LIMITS.maxNameLength, false).text;
      const cleanCustomerName = typedName || createFallbackCustomerName(orderMode, tableSession);

      // What the customer chose, and nothing the server decides for itself.
      const orderItems: QrOrderItemPayload[] = cart.map((item) => ({
        product_id: item.productId,
        quantity: item.quantity,
        variants: item.variants ?? null,
      }));

      let createdOrder: CreatedOrder;

      try {
        createdOrder = await submitOrderWithItems(
          createOrderPayload(pendingOrderNumber, cleanCustomerName),
          orderItems,
        );
      } catch (error) {
        // Nothing was saved. By the time the order arrived it did not cost
        // what the QRIS screen showed, so the server's prices replace the
        // page's and the customer sees the new total before paying again.
        if (error instanceof QrOrderRequestError && error.code === "total_changed" && error.pricing) {
          applyServerPricing(error.pricing);
        }

        throw error;
      }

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
          performedByName: typedName || "Customer QR",
        });

        if (!inventoryUsageResult.batchEnabled) {
          console.warn("Inventory batch tracking skipped because batch SQL is not enabled.");
        }
      } catch (inventoryError) {
        console.warn("Failed to record inventory usage for QR order:", inventoryError);
      }

      if (typedName) {
        localStorage.setItem("customer_name", typedName);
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
      const textRefused =
        error instanceof QrOrderRequestError && error.code === "customer_text" ? error : null;

      // A refusal the page made itself for the name or the notes is not a
      // failure of the payment, so it is not logged as one.
      if (!textRefused) {
        console.error("Payment confirmation error:", JSON.stringify(error, null, 2), error);
      }

      // A refusal says what to do (scan again, an item changed). Only a failure
      // of the server or the network gets the generic message.
      if (error instanceof QrOrderRequestError && error.code === "total_changed") {
        numberTakenInARow.current = 0;
        // The customer has to look at the order again before paying, so the
        // QRIS screen closes on the page that now shows the new prices.
        showWarning(error.message);
        setShowQRISPayment(false);
      } else if (textRefused) {
        numberTakenInARow.current = 0;
        // Nothing was saved. The name or the notes have to be changed first,
        // so the QRIS screen closes on the page where the customer changes them.
        showError(textRefused.message);
        setShowQRISPayment(false);
      } else if (error instanceof QrOrderRequestError && error.code === "order_number_taken") {
        numberTakenInARow.current += 1;

        if (afterOrderNumberTaken(numberTakenInARow.current) === "start again") {
          // The number belongs to another order, so this payment can never be
          // saved under it. Nothing was saved; the payment button makes a new
          // number.
          numberTakenInARow.current = 0;
          showWarning("This order was not saved. Please press \"Proceed to Payment\" again.");
          setShowQRISPayment(false);
        } else {
          showError(error.message);
        }
      } else {
        numberTakenInARow.current = 0;
        showError(
          error instanceof QrOrderRequestError && error.status < 500
            ? error.message
            : "Failed to confirm payment. Please try again.",
        );
      }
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
            maxLength={QR_ORDER_LIMITS.maxNameLength}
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
            maxLength={QR_ORDER_LIMITS.maxNotesLength}
            onChange={(event) => setNotes(event.target.value)}
            placeholder="Any special requests?"
            rows={3}
            className="w-full px-4 py-2.5 border border-gray-300 rounded-lg focus:ring-2 focus:ring-gray-900 focus:border-transparent resize-none"
          />
        </div>

        <OrderSummary
          subtotal={shownTotals.subtotal}
          serviceCharge={shownTotals.serviceCharge}
          tax={shownTotals.tax}
          taxLabel={financialSettings.taxLabel}
          total={shownTotals.total}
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
          totalAmount={shownTotals.total}
          onPaymentConfirmed={handlePaymentConfirmed}
          onCancel={() => setShowQRISPayment(false)}
        />
      )}
    </div>
  );
}
