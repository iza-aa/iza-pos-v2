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
 * The outcome of a token renewal: the account to use, which is null when
 * nobody is signed in or the token could not be renewed, and how long the
 * customer is asked to wait when the account routes turned the renewal away
 * (0 when they did not).
 */
export type CustomerTokenRenewal = {
  account: CustomerAccountSession | null;
  turnedAwayForSeconds: number;
};

/** Seconds from a Retry-After header; the account brake's window when it names none. */
function retryAfterSeconds(header: string | null): number {
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : 60;
}

/**
 * Makes sure the stored account carries a token the order API still accepts.
 * A token that ran out is renewed through the login endpoint, which needs only
 * the phone the customer already signed in with.
 *
 * The account routes share a brake per network address, inside one server
 * process. When it turns the renewal away, the sign-in itself is fine, so the
 * result says how long to wait and the customer is asked to wait, not to sign
 * in again.
 *
 * The stored account is left as it is when the token was not renewed, so a
 * failed renewal does not sign the customer out.
 */
export async function renewStoredCustomerToken(): Promise<CustomerTokenRenewal> {
  const account = getStoredCustomerAccount();
  if (!account || isCustomerTokenUsable(account.supabase_token)) {
    return { account, turnedAwayForSeconds: 0 };
  }

  try {
    const response = await fetch("/api/customer/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: account.phone }),
    });

    if (response.status === 429) {
      return {
        account: null,
        turnedAwayForSeconds: retryAfterSeconds(response.headers.get("Retry-After")),
      };
    }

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
      return { account: null, turnedAwayForSeconds: 0 };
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
    return { account: renewed, turnedAwayForSeconds: 0 };
  } catch {
    return { account: null, turnedAwayForSeconds: 0 };
  }
}

/** The wait as the customer reads it. A minute is the brake's window. */
function waitWords(seconds: number): string {
  if (seconds < 60) {
    return seconds === 1 ? "a second" : `${seconds} seconds`;
  }

  const minutes = Math.ceil(seconds / 60);
  return minutes === 1 ? "a minute" : `${minutes} minutes`;
}

/** When a renewal has to happen before the order, and when the order is paid for and goes out anyway. */
export type RenewalStage = "before the order" | "after the payment";

type RenewalProblemMessages = Record<
  RenewalStage,
  {
    /** How long the renewal was told to wait; the brake's window when nothing was named. */
    turnedAway: (secondsToWait: number) => string;
    failed: () => string;
  }
>;

const RENEWAL_PROBLEM_MESSAGES: RenewalProblemMessages = {
  "before the order": {
    turnedAway: (secondsToWait) =>
      `Too many requests from this network, so your sign-in could not be renewed right now. Please try again in ${waitWords(secondsToWait)}.`,
    failed: () => "Your sign-in could not be renewed. Please sign in again before ordering.",
  },
  "after the payment": {
    // The order goes out now, so there is no wait to name.
    turnedAway: () =>
      "Too many requests from this network, so this order is placed as a guest order. Your sign-in is kept for your next order.",
    failed: () => "Your sign-in ran out, so this order is placed as a guest order. Sign in again after ordering.",
  },
};

/**
 * What to tell the customer about a renewal that did not happen. A renewal the
 * account brake turned away asks for a wait, as long as the brake said; only
 * one that failed asks for a new sign-in.
 */
export function renewalProblemMessage(renewal: CustomerTokenRenewal, stage: RenewalStage): string {
  if (renewal.account) return "";

  const messages = RENEWAL_PROBLEM_MESSAGES[stage];
  return renewal.turnedAwayForSeconds
    ? messages.turnedAway(renewal.turnedAwayForSeconds)
    : messages.failed();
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
