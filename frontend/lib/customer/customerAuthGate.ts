/*
 * The .js extension is what lets the tests load this adapter on plain Node:
 * "next/server" alone does not resolve there, because the package has no
 * exports map. It is the same module in the build.
 */
import { NextResponse } from "next/server.js";

import { admitCustomerAuthRequest } from "./customerAuthHttp.ts";

/**
 * The answer that turns a request away when its address has used up the
 * customer account brake, or null when the request goes on. A route asks this
 * before it reads its body, so a turned-away request costs no database query.
 */
export function customerAuthBrake(request: Request): NextResponse | null {
  const admission = admitCustomerAuthRequest(request);
  if (admission.ok) return null;

  return NextResponse.json(admission.refusal.body, {
    status: admission.refusal.status,
    headers: admission.refusal.headers,
  });
}
