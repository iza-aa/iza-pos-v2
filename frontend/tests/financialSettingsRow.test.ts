import assert from "node:assert/strict";
import test from "node:test";

import {
  defaultFinancialSettings,
  mapFinancialSettingsRow,
} from "../lib/services/bookkeeping/financialSettings.ts";

test("maps the stored settings row, reading numbers stored as text", () => {
  assert.deepEqual(
    mapFinancialSettingsRow({
      tax_enabled: true,
      tax_label: "PPN",
      tax_rate: "11",
      service_charge_enabled: true,
      service_charge_rate: 5,
      prices_include_tax: false,
      updated_at: "2026-01-01T00:00:00Z",
    }),
    {
      taxEnabled: true,
      taxLabel: "PPN",
      taxRate: 11,
      serviceChargeEnabled: true,
      serviceChargeRate: 5,
      pricesIncludeTax: false,
      updatedAt: "2026-01-01T00:00:00Z",
      updatedBy: null,
    },
  );
});

test("falls back to the default settings when nothing is stored", () => {
  assert.deepEqual(mapFinancialSettingsRow(null), defaultFinancialSettings);
});
