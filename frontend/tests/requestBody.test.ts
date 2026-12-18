import assert from "node:assert/strict";
import test from "node:test";

import { readJsonBody } from "../lib/security/requestBody.ts";

/** A POST request whose body arrives in the given pieces. */
function requestWithChunks(chunks: string[]): Request {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });

  return new Request("http://localhost/api/customer/qr-order", {
    method: "POST",
    body,
    duplex: "half",
  } as RequestInit);
}

test("parses a JSON body that fits the limit", async () => {
  const result = await readJsonBody(requestWithChunks(['{"order":', '"x"}']), 1024);

  assert.deepEqual(result, { ok: true, body: { order: "x" } });
});

test("stops reading a body that is larger than the limit instead of buffering it", async () => {
  let pulled = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled += 1;
      controller.enqueue(new Uint8Array(600));
    },
    cancel() {
      cancelled = true;
    },
  });
  const request = new Request("http://localhost/api/customer/qr-order", {
    method: "POST",
    body,
    duplex: "half",
  } as RequestInit);

  const result = await readJsonBody(request, 1024);

  assert.deepEqual(result, { ok: false, reason: "too_large" });
  assert.equal(cancelled, true);
  assert.equal(pulled <= 3, true);
});

test("rejects a body that is not JSON", async () => {
  assert.deepEqual(await readJsonBody(requestWithChunks(["not json"]), 1024), {
    ok: false,
    reason: "invalid_json",
  });
  assert.deepEqual(await readJsonBody(requestWithChunks([]), 1024), {
    ok: false,
    reason: "invalid_json",
  });
});
