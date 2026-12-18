import assert from "node:assert/strict";
import test from "node:test";

import {
  getStoredCustomerAccount,
  isCustomerTokenUsable,
  refreshStoredCustomerToken,
  saveCustomerAccount,
  type CustomerAccountSession,
} from "../lib/customer/customerAccount.ts";

/** The account helpers read the global localStorage lazily, so a stub is enough. */
function useLocalStorage(): Map<string, string> {
  const store = new Map<string, string>();

  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, String(value));
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
      clear: () => store.clear(),
    },
  });

  return store;
}

/** A customer token with the given shape: only the payload matters here. */
function tokenWithPayload(payload: Record<string, unknown>): string {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");

  return `${encode({ alg: "HS256", typ: "JWT" })}.${encode(payload)}.signature`;
}

/** A token for the fixed clock the pure checks run against. */
const NOW = Date.parse("2026-12-19T10:00:00Z");
const tokenExpiringAt = (secondsFromEpoch: number) =>
  tokenWithPayload({ sub: "cust-1", exp: secondsFromEpoch });

/*
 * The renewal reads the real clock, so these two are placed around it rather
 * than around NOW.
 */
const nowSeconds = Math.floor(Date.now() / 1000);
const expiredToken = tokenExpiringAt(nowSeconds - 3600);
const validToken = tokenExpiringAt(nowSeconds + 3600);

const ACCOUNT: CustomerAccountSession = {
  id: "cust-1",
  name: "Budi",
  phone: "081234567890",
  email: null,
  loyalty_points: 120,
  member_since: "2026-01-02T00:00:00Z",
  supabase_token: expiredToken,
};

function stubFetch(...responses: Array<Response | Error>): { calls: unknown[] } {
  const calls: unknown[] = [];
  let index = 0;

  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    writable: true,
    value: async (input: unknown, init?: RequestInit) => {
      calls.push({ input, init });

      const next = responses[index++];
      if (next instanceof Error) throw next;
      return next ?? new Response("{}", { status: 500 });
    },
  });

  return { calls };
}

function loginResponse(customer: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify({ success: true, customer }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("a token is usable while its expiry is more than a minute away", () => {
  assert.equal(isCustomerTokenUsable(tokenExpiringAt(NOW / 1000 + 3600), NOW), true);
  assert.equal(isCustomerTokenUsable(tokenExpiringAt(NOW / 1000 + 61), NOW), true);
});

test("an expired token, or one inside its last minute, is not usable", () => {
  assert.equal(isCustomerTokenUsable(tokenExpiringAt(NOW / 1000 - 3600), NOW), false);
  assert.equal(isCustomerTokenUsable(tokenExpiringAt(NOW / 1000 + 60), NOW), false);
});

test("a missing or unreadable token is not usable", () => {
  assert.equal(isCustomerTokenUsable(undefined, NOW), false);
  assert.equal(isCustomerTokenUsable("", NOW), false);
  assert.equal(isCustomerTokenUsable("not-a-token", NOW), false);
  assert.equal(isCustomerTokenUsable("a.b", NOW), false);
  assert.equal(isCustomerTokenUsable(tokenExpiringAt(NaN), NOW), false);
  assert.equal(isCustomerTokenUsable(tokenWithPayload({ sub: "cust-1" }), NOW), false);
});

test("renews an expired token through the login endpoint and stores what it returned", async () => {
  useLocalStorage();
  saveCustomerAccount(ACCOUNT);

  const { calls } = stubFetch(
    loginResponse({ ...ACCOUNT, supabase_token: validToken, loyalty_points: 150 }),
  );

  const account = await refreshStoredCustomerToken();

  assert.equal(account?.supabase_token, validToken);
  assert.equal(account?.loyalty_points, 150);
  assert.equal(getStoredCustomerAccount()?.supabase_token, validToken);

  assert.equal(calls.length, 1);
  const [call] = calls as Array<{ input: unknown; init?: RequestInit }>;
  assert.equal(call.input, "/api/customer/login");
  assert.equal(call.init?.method, "POST");
  assert.deepEqual(JSON.parse(String(call.init?.body)), { phone: ACCOUNT.phone });
});

test("leaves an account with a usable token alone", async () => {
  useLocalStorage();
  saveCustomerAccount({ ...ACCOUNT, supabase_token: validToken });

  const { calls } = stubFetch();

  const account = await refreshStoredCustomerToken();

  assert.deepEqual(account, { ...ACCOUNT, supabase_token: validToken });
  assert.equal(calls.length, 0);
});

test("asks for no account when nobody is signed in", async () => {
  useLocalStorage();

  const { calls } = stubFetch();

  assert.equal(await refreshStoredCustomerToken(), null);
  assert.equal(calls.length, 0);
});

test("returns null and keeps the stored account when the renewal is refused", async () => {
  useLocalStorage();
  saveCustomerAccount(ACCOUNT);

  stubFetch(new Response(JSON.stringify({ success: false, error: "no" }), { status: 401 }));

  assert.equal(await refreshStoredCustomerToken(), null);
  assert.equal(getStoredCustomerAccount()?.id, ACCOUNT.id);
});

test("returns null when the login answers without a usable token", async () => {
  useLocalStorage();
  saveCustomerAccount(ACCOUNT);

  stubFetch(loginResponse({ ...ACCOUNT, supabase_token: expiredToken }));

  assert.equal(await refreshStoredCustomerToken(), null);
  assert.equal(getStoredCustomerAccount()?.supabase_token, expiredToken);
});

test("returns null when the renewal cannot reach the server", async () => {
  useLocalStorage();
  saveCustomerAccount(ACCOUNT);

  stubFetch(new Error("offline"));

  assert.equal(await refreshStoredCustomerToken(), null);
  assert.equal(getStoredCustomerAccount()?.id, ACCOUNT.id);
});
