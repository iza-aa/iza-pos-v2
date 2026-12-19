import type { BookkeepingFinancialSettings } from "./bookkeepingTypes";

export const defaultFinancialSettings: BookkeepingFinancialSettings = {
  taxEnabled: false,
  taxLabel: "PPN",
  taxRate: 0,
  serviceChargeEnabled: false,
  serviceChargeRate: 0,
  pricesIncludeTax: false,
  updatedAt: null,
  updatedBy: null,
};

export type FinancialSettingsRow = {
  tax_enabled: boolean | null;
  tax_label: string | null;
  tax_rate: number | string | null;
  service_charge_enabled: boolean | null;
  service_charge_rate: number | string | null;
  prices_include_tax: boolean | null;
  updated_at?: string | null;
};

const toNumber = (value: unknown) => {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
};

/** Maps one row of `bookkeeping_financial_settings`; null falls back to the defaults. */
export const mapFinancialSettingsRow = (row: FinancialSettingsRow | null): BookkeepingFinancialSettings => {
  if (!row) return defaultFinancialSettings;

  return {
    taxEnabled: Boolean(row.tax_enabled),
    taxLabel: row.tax_label || defaultFinancialSettings.taxLabel,
    taxRate: toNumber(row.tax_rate),
    serviceChargeEnabled: Boolean(row.service_charge_enabled),
    serviceChargeRate: toNumber(row.service_charge_rate),
    pricesIncludeTax: Boolean(row.prices_include_tax),
    updatedAt: row.updated_at ?? null,
    updatedBy: null,
  };
};

export type OrderFinancialTotals = {
  subtotal: number;
  serviceCharge: number;
  tax: number;
  total: number;
};

type OrderFinancialOptions = {
  orderType?: string | null;
  fulfillmentMethod?: string | null;
};

const roundMoney = (value: number) => Math.round(value);

const isDineInOrder = (orderType?: string | null) => {
  return (orderType ?? "").trim().toLowerCase().replace(/[-_]/g, " ").includes("dine");
};

const shouldApplyServiceCharge = (options: OrderFinancialOptions) => {
  const fulfillmentMethod = (options.fulfillmentMethod ?? "")
    .trim()
    .toLowerCase()
    .replace(/[-_]/g, " ");

  if (fulfillmentMethod === "counter pickup") return false;
  if (fulfillmentMethod === "table service") return true;

  return isDineInOrder(options.orderType);
};

export function calculateOrderFinancialTotals(
  rawSubtotal: number,
  settings: BookkeepingFinancialSettings = defaultFinancialSettings,
  options: OrderFinancialOptions = {},
): OrderFinancialTotals {
  const subtotal = Math.max(Number(rawSubtotal) || 0, 0);
  const taxRate = settings.taxEnabled ? Math.max(Number(settings.taxRate) || 0, 0) / 100 : 0;
  const serviceChargeRate =
    settings.serviceChargeEnabled && shouldApplyServiceCharge(options)
      ? Math.max(Number(settings.serviceChargeRate) || 0, 0) / 100
      : 0;
  const serviceCharge = roundMoney(subtotal * serviceChargeRate);

  if (taxRate <= 0) {
    return {
      subtotal: roundMoney(subtotal),
      serviceCharge,
      tax: 0,
      total: roundMoney(subtotal + serviceCharge),
    };
  }

  if (settings.pricesIncludeTax) {
    const preTaxSubtotal = roundMoney(subtotal / (1 + taxRate));
    const tax = roundMoney(subtotal - preTaxSubtotal);

    return {
      subtotal: preTaxSubtotal,
      serviceCharge,
      tax,
      total: roundMoney(subtotal + serviceCharge),
    };
  }

  const tax = roundMoney(subtotal * taxRate);

  return {
    subtotal: roundMoney(subtotal),
    serviceCharge,
    tax,
    total: roundMoney(subtotal + serviceCharge + tax),
  };
}
