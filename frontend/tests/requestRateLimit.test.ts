import assert from "node:assert/strict";
import test from "node:test";

import {
  checkRequestRateLimit,
  createRateLimitStore,
  getClientIp,
} from "../lib/security/requestRateLimit.ts";

const MINUTE = 60_000;

test("allows requests up to the limit inside the window and refuses the next one", () => {
  const store = createRateLimitStore();
  const policy = { limit: 3, windowMs: MINUTE };

  assert.equal(checkRequestRateLimit(store, "1.1.1.1", policy, 0).ok, true);
  assert.equal(checkRequestRateLimit(store, "1.1.1.1", policy, 1000).ok, true);
  assert.equal(checkRequestRateLimit(store, "1.1.1.1", policy, 2000).ok, true);

  const refused = checkRequestRateLimit(store, "1.1.1.1", policy, 3000);
  assert.equal(refused.ok, false);
  if (refused.ok) return;
  assert.equal(refused.retryAfterSeconds, 57);
});

test("forgets requests that have left the window", () => {
  const store = createRateLimitStore();
  const policy = { limit: 2, windowMs: MINUTE };

  assert.equal(checkRequestRateLimit(store, "1.1.1.1", policy, 0).ok, true);
  assert.equal(checkRequestRateLimit(store, "1.1.1.1", policy, 1000).ok, true);
  assert.equal(checkRequestRateLimit(store, "1.1.1.1", policy, 2000).ok, false);
  assert.equal(checkRequestRateLimit(store, "1.1.1.1", policy, MINUTE + 1).ok, true);
});

test("tracks clients separately", () => {
  const store = createRateLimitStore();
  const policy = { limit: 1, windowMs: MINUTE };

  assert.equal(checkRequestRateLimit(store, "1.1.1.1", policy, 0).ok, true);
  assert.equal(checkRequestRateLimit(store, "1.1.1.1", policy, 1).ok, false);
  assert.equal(checkRequestRateLimit(store, "2.2.2.2", policy, 1).ok, true);
});

test("bounds how many clients it remembers", () => {
  const store = createRateLimitStore({ maxKeys: 2 });
  const policy = { limit: 5, windowMs: MINUTE };

  checkRequestRateLimit(store, "a", policy, 0);
  checkRequestRateLimit(store, "b", policy, 1);
  checkRequestRateLimit(store, "c", policy, 2);

  assert.equal(store.size, 2);
});

const requestWithHeaders = (headers: Record<string, string>) =>
  new Request("https://example.test/api/customer/qr-order", { headers });

test("names the client by the address the platform in front of the app reports", () => {
  // The platform sets x-real-ip to the address that connected to it, whatever
  // the client wrote into the forwarding header.
  const behindPlatform = requestWithHeaders({
    "x-real-ip": "203.0.113.7",
    "x-forwarded-for": "198.51.100.2, 203.0.113.7",
  });
  assert.equal(getClientIp(behindPlatform), "203.0.113.7");

  // Without it, the last entry is the one the forwarder added: the client
  // chooses every entry before it.
  const forwarded = requestWithHeaders({ "x-forwarded-for": "198.51.100.2, 203.0.113.7" });
  assert.equal(getClientIp(forwarded), "203.0.113.7");
});

test("names no client when no address is reported", () => {
  assert.equal(getClientIp(requestWithHeaders({})), null);
  assert.equal(getClientIp(requestWithHeaders({ "x-forwarded-for": " , " })), null);
});
