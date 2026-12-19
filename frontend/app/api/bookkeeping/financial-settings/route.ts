import { NextResponse } from "next/server";
import { createBookkeepingSupabaseClient } from "@/lib/services/bookkeeping/bookkeepingServer";
import {
  defaultFinancialSettings,
  mapFinancialSettingsRow,
  type FinancialSettingsRow,
} from "@/lib/services/bookkeeping/financialSettings";

export async function GET() {
  try {
    const supabase = createBookkeepingSupabaseClient();
    const { data, error } = await supabase
      .from("bookkeeping_financial_settings")
      .select("tax_enabled, tax_label, tax_rate, service_charge_enabled, service_charge_rate, prices_include_tax, updated_at")
      .eq("id", "global")
      .maybeSingle();

    if (error) throw error;

    return NextResponse.json({ settings: mapFinancialSettingsRow(data as FinancialSettingsRow | null) });
  } catch (error) {
    console.warn("Falling back to default financial settings:", error);
    return NextResponse.json({ settings: defaultFinancialSettings });
  }
}
