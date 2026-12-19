import assert from "node:assert/strict";
import test from "node:test";

import {
  checkRequestRateLimit,
  createRateLimitStore,
  clientAddressBucket,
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

test("forgets the client that has been idle longest, not the one seen first", () => {
  const store = createRateLimitStore({ maxKeys: 2 });
  const policy = { limit: 5, windowMs: MINUTE };

  checkRequestRateLimit(store, "a", policy, 0);
  checkRequestRateLimit(store, "b", policy, 1);
  checkRequestRateLimit(store, "a", policy, 2);
  checkRequestRateLimit(store, "c", policy, 3);

  assert.equal(store.has("a"), true);
  assert.equal(store.has("c"), true);
  assert.equal(store.has("b"), false);
});

const requestWithHeaders = (headers: Record<string, string>) =>
  new Request("https://example.test/api/customer/qr-order", { headers });

test("names the client by the bucket of the address the platform in front of the app reports", () => {
  // The platform sets x-real-ip to the address that connected to it, whatever
  // the client wrote into the forwarding header.
  const behindPlatform = requestWithHeaders({
    "x-real-ip": "203.0.113.7",
    "x-forwarded-for": "198.51.100.2, 203.0.113.7",
  });
  assert.equal(clientAddressBucket(behindPlatform), "203.0.113.7");

  // Without it, the last entry is the one the forwarder added: the client
  // chooses every entry before it.
  const forwarded = requestWithHeaders({ "x-forwarded-for": "198.51.100.2, 203.0.113.7" });
  assert.equal(clientAddressBucket(forwarded), "203.0.113.7");
});

test("names no client when no address is reported", () => {
  assert.equal(clientAddressBucket(requestWithHeaders({})), null);
  assert.equal(clientAddressBucket(requestWithHeaders({ "x-forwarded-for": " , " })), null);
});

test("ignores a reported address that is not an address", () => {
  // Only a real address names a client; anything else would let a caller pick
  // or dodge a bucket by sending text.
  assert.equal(clientAddressBucket(requestWithHeaders({ "x-real-ip": "unknown" })), null);
  assert.equal(clientAddressBucket(requestWithHeaders({ "x-real-ip": "999.1.1.1" })), null);
  assert.equal(
    clientAddressBucket(
      requestWithHeaders({ "x-real-ip": "unknown", "x-forwarded-for": "198.51.100.2, 203.0.113.7" }),
    ),
    "203.0.113.7",
  );
});

test("uses the last non-empty forwarding entry and nothing before a malformed one", () => {
  assert.equal(
    clientAddressBucket(requestWithHeaders({ "x-forwarded-for": "198.51.100.2, 203.0.113.7, " })),
    "203.0.113.7",
  );

  // Skipping past a malformed last entry would hand the bucket to text the
  // client wrote, so the client stays unnamed instead.
  assert.equal(
    clientAddressBucket(requestWithHeaders({ "x-forwarded-for": "198.51.100.2, not-an-address" })),
    null,
  );
});

test("puts an IPv6 client and every other address in its /64 in one bucket", () => {
  // One client owns a whole /64, so counting addresses separately would let it
  // start a fresh bucket for every request.
  const first = requestWithHeaders({ "x-real-ip": "2001:db8:1:2:3:4:5:6" });
  const second = requestWithHeaders({ "x-real-ip": "2001:db8:1:2:7000:8:9:10" });
  assert.equal(clientAddressBucket(first), "2001:db8:1:2::/64");
  assert.equal(clientAddressBucket(second), "2001:db8:1:2::/64");

  const shortened = requestWithHeaders({ "x-real-ip": "2001:db8::1" });
  assert.equal(clientAddressBucket(shortened), "2001:db8:0:0::/64");
});

test("counts an IPv4-mapped address as the IPv4 address it carries, however it is spelled", () => {
  // Every spelling carries the same IPv4 client, so every spelling shares that
  // client's bucket. One shared bucket for all of them is a bucket anyone can
  // fill for everyone.
  const spellings = ["::ffff:203.0.113.7", "::FFFF:203.0.113.7", "0:0:0:0:0:ffff:203.0.113.7", "::ffff:cb00:7107"];

  for (const spelling of spellings) {
    assert.equal(clientAddressBucket(requestWithHeaders({ "x-real-ip": spelling })), "203.0.113.7", spelling);
  }
});

test("reads an address with leading zeros, and refuses text that only looks like one", () => {
  assert.equal(clientAddressBucket(requestWithHeaders({ "x-real-ip": "010.001.002.003" })), "10.1.2.3");

  // An IPv4 address inside an IPv6 address belongs to that network, which is
  // the client here, not to the IPv4 client it spells.
  assert.equal(clientAddressBucket(requestWithHeaders({ "x-real-ip": "2001:db8::1.2.3.4" })), "2001:db8:0:0::/64");

  const notAnAddress = ["1::2::3", "1:2:3:4:5:6:7", "1.2.3.4:5678", "fe80::1%eth0", "1.2.3.4.5"];
  for (const text of notAnAddress) {
    assert.equal(clientAddressBucket(requestWithHeaders({ "x-real-ip": text })), null, text);
  }
});
