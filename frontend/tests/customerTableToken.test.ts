import assert from "node:assert/strict";
import test from "node:test";

import {
  clearCustomerTableSession,
  getStoredCustomerTableSession,
  getStoredCustomerTableToken,
  saveCustomerTableSession,
  saveCustomerTableToken,
} from "../lib/customer/customerSession.ts";

/** The session helpers read the global localStorage lazily, so a stub is enough. */
function useEmptyLocalStorage(): void {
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
}

const SESSION = {
  session_id: "5b0d8f2e-6b1f-4a3e-9c2d-7f1e0d9c8b7a",
  table_id: "t-1",
  table_number: "A4",
  floor_id: null,
  floor_name: null,
  capacity: 4,
  status: null,
  started_at: "2026-12-19T00:00:00Z",
};

test("reads no table token before one was stored", () => {
  useEmptyLocalStorage();

  assert.equal(getStoredCustomerTableToken(), null);
});

test("keeps the scanned table token next to the table session", () => {
  useEmptyLocalStorage();
  saveCustomerTableSession(SESSION);

  saveCustomerTableToken("qr_9c4b6f2af7424cae8ce44c6a3554c81d");

  assert.equal(getStoredCustomerTableToken(), "qr_9c4b6f2af7424cae8ce44c6a3554c81d");
  assert.equal(getStoredCustomerTableSession()?.session_id, SESSION.session_id);
});

test("forgets the table token together with the table session", () => {
  useEmptyLocalStorage();
  saveCustomerTableSession(SESSION);
  saveCustomerTableToken("qr_9c4b6f2af7424cae8ce44c6a3554c81d");

  clearCustomerTableSession();

  assert.equal(getStoredCustomerTableToken(), null);
  assert.equal(getStoredCustomerTableSession(), null);
});
