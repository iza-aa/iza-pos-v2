import assert from "node:assert/strict";
import test from "node:test";

import { createSupabaseJwt, verifySupabaseJwt } from "../lib/auth/supabaseJwt.ts";

process.env.SUPABASE_JWT_SECRET = "unit-test-secret";

test("reads the customer id from a token this server signed", async () => {
  const token = await createSupabaseJwt({ role: "authenticated", app_role: "customer", sub: "customer-1" });

  const payload = await verifySupabaseJwt(token, "customer");

  assert.equal(payload?.sub, "customer-1");
});

test("returns null for a token signed with another secret", async () => {
  const token = await createSupabaseJwt({ role: "authenticated", app_role: "customer", sub: "customer-1" });

  process.env.SUPABASE_JWT_SECRET = "another-secret";
  try {
    assert.equal(await verifySupabaseJwt(token, "customer"), null);
  } finally {
    process.env.SUPABASE_JWT_SECRET = "unit-test-secret";
  }
});

test("returns null for an expired token or one issued for another role", async () => {
  const expired = await createSupabaseJwt({
    role: "authenticated",
    app_role: "customer",
    sub: "customer-1",
    expiresInSeconds: -60,
  });
  const staff = await createSupabaseJwt({ role: "authenticated", app_role: "staff", sub: "staff-1" });

  assert.equal(await verifySupabaseJwt(expired, "customer"), null);
  assert.equal(await verifySupabaseJwt(staff, "customer"), null);
  assert.equal((await verifySupabaseJwt(staff, "staff"))?.sub, "staff-1");
});

test("returns null for a malformed token", async () => {
  assert.equal(await verifySupabaseJwt("not-a-token", "customer"), null);
  assert.equal(await verifySupabaseJwt("", "customer"), null);
  assert.equal(await verifySupabaseJwt("a.b.c", "customer"), null);
});
