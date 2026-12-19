import assert from "node:assert/strict";
import test from "node:test";

import { PICKUP_CODE_PATTERN, createPickupCode } from "../lib/orders/pickupCode.ts";

test("makes a nine-digit takeaway code from the digits it is given", () => {
  assert.equal(createPickupCode(() => [4, 5, 0, 0, 0, 1, 2, 3, 4]), "TA-450001234");
});

test("never lets a code start with a zero, so it reads the same as a number", () => {
  assert.equal(createPickupCode(() => [0, 0, 0, 0, 0, 0, 0, 0, 0]), "TA-100000000");
});

test("codes made without guidance differ from each other and fit the pattern", () => {
  const codes = new Set(Array.from({ length: 200 }, () => createPickupCode()));

  assert.equal(codes.size, 200);
  for (const code of codes) {
    assert.match(code, PICKUP_CODE_PATTERN);
  }
});
