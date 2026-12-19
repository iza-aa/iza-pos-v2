import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  admitCustomerAuthRequest,
  CUSTOMER_AUTH_RATE_POLICY,
  getCustomerAuthRateLimitStore,
  type CustomerAuthAdmission,
} from "../lib/customer/customerAuthHttp.ts";
import { customerAuthBrake } from "../lib/customer/customerAuthGate.ts";
import { createRateLimitStore } from "../lib/security/requestRateLimit.ts";

const ORIGIN = "https://pos.example.test";
const CLIENT = { "x-real-ip": "203.0.113.7" };
const MESSAGE = "Too many requests from this network. Please try again in a minute.";

/** Every public route that looks a customer up by a phone number or an email address the request supplies. */
const ROUTES = [
  "/api/customer/login",
  "/api/customer/register",
  "/api/customer/forgot-password",
  "/api/customer/auth/check-availability",
  "/api/customer/auth/resolve-identifier",
  "/api/customer/auth/sync",
];

const post = (route = ROUTES[0], headers: Record<string, string> = CLIENT) =>
  new Request(`${ORIGIN}${route}`, {
    method: "POST",
    body: "{}",
    headers: { "content-type": "application/json", ...headers },
  });

const admit = (request: Request, store = createRateLimitStore(), now = 0) =>
  admitCustomerAuthRequest(request, { store, now });

/** The refusal of a request that was not admitted; fails when it was. */
const refusalOf = (result: CustomerAuthAdmission) => {
  assert.equal(result.ok, false);
  if (result.ok) throw new Error("the request was admitted");
  return result.refusal;
};

test("lets an address through until it has used up the limit", () => {
  const store = createRateLimitStore();

  for (let index = 0; index < CUSTOMER_AUTH_RATE_POLICY.limit; index += 1) {
    assert.deepEqual(admit(post(), store), { ok: true });
  }

  assert.deepEqual(refusalOf(admit(post(), store)), {
    status: 429,
    body: { success: false, error: MESSAGE },
    headers: { "Retry-After": "60" },
  });
});

test("counts all of these routes together", () => {
  const store = createRateLimitStore();
  let admitted = 0;

  for (let index = 0; index < CUSTOMER_AUTH_RATE_POLICY.limit + ROUTES.length; index += 1) {
    if (admit(post(ROUTES[index % ROUTES.length]), store).ok) admitted += 1;
  }

  // Switching to another route does not start a fresh count.
  assert.equal(admitted, CUSTOMER_AUTH_RATE_POLICY.limit);
  for (const route of ROUTES) {
    assert.equal(refusalOf(admit(post(route), store)).status, 429);
  }
});

test("counts each address on its own", () => {
  const store = createRateLimitStore();

  for (let index = 0; index < CUSTOMER_AUTH_RATE_POLICY.limit; index += 1) {
    admit(post(), store);
  }

  assert.deepEqual(admit(post(ROUTES[0], { "x-real-ip": "198.51.100.9" }), store), { ok: true });
});

test("lets an address try again once the window has passed", () => {
  const store = createRateLimitStore();

  for (let index = 0; index < CUSTOMER_AUTH_RATE_POLICY.limit; index += 1) {
    admit(post(), store, 0);
  }

  assert.equal(refusalOf(admit(post(), store, 59_999)).headers["Retry-After"], "1");
  assert.deepEqual(admit(post(), store, 60_000), { ok: true });
});

test("counts nothing when no address is reported", () => {
  // With no address there is no bucket to fill: one shared bucket for every
  // such request would let anyone lock every customer out.
  const store = createRateLimitStore();

  for (let index = 0; index < CUSTOMER_AUTH_RATE_POLICY.limit + 10; index += 1) {
    assert.deepEqual(admit(post(ROUTES[0], {}), store), { ok: true });
  }

  assert.equal(store.size, 0);
});

test("decides without reading the body", async () => {
  const store = createRateLimitStore();

  for (let index = 0; index < CUSTOMER_AUTH_RATE_POLICY.limit; index += 1) {
    admit(post(), store);
  }

  // A stream that holds nothing back hands its body over only to whoever
  // reads it, so a read shows up as one pull.
  let pulls = 0;
  const streaming = new Request(`${ORIGIN}${ROUTES[0]}`, {
    method: "POST",
    body: new ReadableStream(
      {
        pull(controller) {
          pulls += 1;
          controller.enqueue(new TextEncoder().encode("{}"));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    ),
    // A stream body is sent while the request is still open; Node asks for this to be said.
    duplex: "half",
    headers: { "content-type": "application/json", ...CLIENT },
  } as RequestInit);

  assert.equal(refusalOf(admit(streaming, store)).status, 429);
  await streaming.body?.cancel();

  assert.equal(pulls, 0);
});

test("allows thirty requests a minute per address", () => {
  // Everyone behind one address counts together: one sign-in costs two
  // requests and a returning customer whose token ran out costs one.
  assert.deepEqual(CUSTOMER_AUTH_RATE_POLICY, { limit: 30, windowMs: 60_000 });
});

test("keeps one store behind the brake", () => {
  const store = getCustomerAuthRateLimitStore();

  assert.equal(getCustomerAuthRateLimitStore(), store);
  // The store is on globalThis rather than at module level because a hot
  // reload of this module evaluates it again, and no other bundler or
  // runtime promises to share the copies the routes carry.
  assert.equal((globalThis as { customerAuthRateLimitStore?: unknown }).customerAuthRateLimitStore, store);
});

test("the route adapter lets an admitted request through", () => {
  // From an address of its own, so this does not depend on running before
  // the test below fills the store for the other one.
  assert.equal(customerAuthBrake(post(ROUTES[0], { "x-real-ip": "198.51.100.9" })), null);
});

test("the route adapter answers a turned-away request with the message and the wait", async () => {
  const store = getCustomerAuthRateLimitStore();

  // The adapter reads the real clock, so this store is filled against it.
  for (let index = 0; index < CUSTOMER_AUTH_RATE_POLICY.limit; index += 1) {
    admitCustomerAuthRequest(post(), { store });
  }

  const answer = customerAuthBrake(post());
  assert.ok(answer);

  // The wait counts down from the window, against the real clock.
  const wait = Number(answer.headers.get("Retry-After"));

  assert.equal(answer.status, 429);
  assert.ok(Number.isInteger(wait) && wait >= 1 && wait <= 60);
  assert.deepEqual(await answer.json(), { success: false, error: MESSAGE });
});

test("the text of each of these routes turns a request away before it reads its body", () => {
  /*
   * The handlers cannot be loaded on plain Node, so their text is what is
   * pinned: the brake is the first statement of the handler's try block, its
   * answer is returned when it is set, and nothing reads the body before it.
   */
  const guardedReturn =
    /try\s*\{\s*const\s+(\w+)\s*=\s*customerAuthBrake\(\s*(\w+)\s*\)\s*;\s*if\s*\(\s*\1\s*\)\s*return\s+\1\s*;/;

  for (const route of ROUTES) {
    const source = readFileSync(fileURLToPath(new URL(`../app${route}/route.ts`, import.meta.url)), "utf8");
    const handler = /export async function POST\(\s*(\w+)/.exec(source);
    assert.ok(handler, `${route}: no POST handler`);

    const body = source.slice(handler.index);
    const guard = guardedReturn.exec(body);
    const bodyRead = /\.json\(\)|readJsonBody\(/.exec(body);

    assert.ok(guard, `${route}: the brake is not asked first`);
    assert.equal(guard[2], handler[1], `${route}: the brake is asked about something other than the request`);
    assert.ok(!bodyRead || guard.index < bodyRead.index, `${route}: the body is read before the brake is asked`);
  }
});
