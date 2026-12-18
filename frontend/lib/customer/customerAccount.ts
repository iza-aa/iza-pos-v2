"use client";

export interface CustomerAccountSession {
  id: string;
  name: string;
  phone: string;
  email: string | null;
  loyalty_points: number;
  member_since: string | null;
  supabase_token?: string;
}

const CUSTOMER_SESSION_KEY = "customer_session";
const CUSTOMER_ID_KEY = "customer_id";
const CUSTOMER_NAME_KEY = "customer_name";
const CUSTOMER_PHONE_KEY = "customer_phone";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function normalizePoints(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  return 0;
}

export function getStoredCustomerAccount(): CustomerAccountSession | null {
  const value = localStorage.getItem(CUSTOMER_SESSION_KEY);

  if (!value) {
    return null;
  }

  try {
    const parsed = JSON.parse(value) as unknown;

    if (!isRecord(parsed)) {
      clearCustomerAccount();
      return null;
    }

    if (
      typeof parsed.id !== "string" ||
      typeof parsed.name !== "string" ||
      typeof parsed.phone !== "string"
    ) {
      clearCustomerAccount();
      return null;
    }

    return {
      id: parsed.id,
      name: parsed.name,
      phone: parsed.phone,
      email: typeof parsed.email === "string" ? parsed.email : null,
      loyalty_points: normalizePoints(parsed.loyalty_points),
      member_since:
        typeof parsed.member_since === "string" ? parsed.member_since : null,
      supabase_token: typeof parsed.supabase_token === "string" ? parsed.supabase_token : undefined,
    };
  } catch {
    clearCustomerAccount();
    return null;
  }
}

export function saveCustomerAccount(session: CustomerAccountSession): void {
  localStorage.setItem(CUSTOMER_SESSION_KEY, JSON.stringify(session));
  localStorage.setItem(CUSTOMER_ID_KEY, session.id);
  localStorage.setItem(CUSTOMER_NAME_KEY, session.name);
  localStorage.setItem(CUSTOMER_PHONE_KEY, session.phone);
}

export function clearCustomerAccount(): void {
  localStorage.removeItem(CUSTOMER_SESSION_KEY);
  localStorage.removeItem(CUSTOMER_ID_KEY);
  localStorage.removeItem(CUSTOMER_NAME_KEY);
  localStorage.removeItem(CUSTOMER_PHONE_KEY);
}

export function isCustomerLoggedIn(): boolean {
  return getStoredCustomerAccount() !== null;
}

const TOKEN_EXPIRY_MARGIN_SECONDS = 60;

/**
 * Whether a customer token exists and has not run out. The margin keeps a
 * token from running out between this check and the order that uses it.
 */
export function isCustomerTokenUsable(token: string | undefined, now = Date.now()): boolean {
  if (!token) {
    return false;
  }

  try {
    const payloadPart = token.split(".")[1];
    if (!payloadPart) {
      return false;
    }

    const base64 = payloadPart.replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    const payload = JSON.parse(new TextDecoder().decode(bytes)) as unknown;

    if (!isRecord(payload) || typeof payload.exp !== "number") {
      return false;
    }

    return payload.exp * 1000 > now + TOKEN_EXPIRY_MARGIN_SECONDS * 1000;
  } catch {
    return false;
  }
}

/**
 * Makes sure the stored account carries a token the order API still accepts.
 * A token that ran out is renewed through the login endpoint, which needs only
 * the phone the customer already signed in with.
 *
 * Returns the account, or null when the token could not be renewed. The stored
 * account is left as it is, so a failed renewal does not sign the customer out.
 */
export async function refreshStoredCustomerToken(): Promise<CustomerAccountSession | null> {
  const account = getStoredCustomerAccount();
  if (!account || isCustomerTokenUsable(account.supabase_token)) {
    return account;
  }

  try {
    const response = await fetch("/api/customer/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: account.phone }),
    });

    const result = (await response.json()) as {
      success?: boolean;
      customer?: Partial<CustomerAccountSession>;
    };

    const customer = result.customer;
    if (
      !response.ok ||
      !result.success ||
      !customer ||
      typeof customer.id !== "string" ||
      typeof customer.name !== "string" ||
      typeof customer.phone !== "string" ||
      !isCustomerTokenUsable(customer.supabase_token)
    ) {
      return null;
    }

    const renewed: CustomerAccountSession = {
      id: customer.id,
      name: customer.name,
      phone: customer.phone,
      email: typeof customer.email === "string" ? customer.email : null,
      loyalty_points: normalizePoints(customer.loyalty_points),
      member_since: typeof customer.member_since === "string" ? customer.member_since : null,
      supabase_token: customer.supabase_token,
    };

    saveCustomerAccount(renewed);
    return renewed;
  } catch {
    return null;
  }
}

export function formatMemberSince(value: string | null): string {
  if (!value) {
    return "-";
  }

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return value;
  }

  return date.toLocaleDateString("id-ID", {
    month: "short",
    year: "numeric",
  });
}
