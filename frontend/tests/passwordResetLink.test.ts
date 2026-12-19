import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import * as nodeModule from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { NextRequest } from "next/server";

import { passwordResetBaseUrl } from "../lib/security/passwordResetLink.ts";

const SETTINGS = ["NEXT_PUBLIC_APP_URL", "NEXT_PUBLIC_SITE_URL"] as const;

/** Runs `run` with only the given address settings, and puts the old ones back. */
async function withSettings(
  values: Partial<Record<(typeof SETTINGS)[number], string>>,
  run: () => void | Promise<void>,
) {
  const saved = SETTINGS.map((name) => [name, process.env[name]] as const);
  for (const name of SETTINGS) delete process.env[name];
  Object.assign(process.env, values);
  try {
    await run();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test("prefers the first setting over the second and drops its trailing slash", async () => {
  // The second setting is another address, so an order that is swapped shows.
  await withSettings(
    {
      NEXT_PUBLIC_APP_URL: "https://pos.example.com/",
      NEXT_PUBLIC_SITE_URL: "https://site.example",
    },
    () => {
      assert.equal(
        passwordResetBaseUrl("https://served-on.example"),
        "https://pos.example.com",
      );
    },
  );
});

test("reads the second setting when the first is unset", async () => {
  await withSettings({ NEXT_PUBLIC_SITE_URL: "https://pos.example.com" }, () => {
    assert.equal(
      passwordResetBaseUrl("https://served-on.example"),
      "https://pos.example.com",
    );
  });
});

test("reads the second setting when the first has no protocol", async () => {
  await withSettings(
    {
      NEXT_PUBLIC_APP_URL: "pos.example.com",
      NEXT_PUBLIC_SITE_URL: "https://pos.example.com",
    },
    () => {
      assert.equal(
        passwordResetBaseUrl("https://served-on.example"),
        "https://pos.example.com",
      );
    },
  );
});

test("ignores a configured address that has no protocol", async () => {
  await withSettings({ NEXT_PUBLIC_APP_URL: "pos.example.com" }, () => {
    assert.equal(
      passwordResetBaseUrl("https://served-on.example"),
      "https://served-on.example",
    );
  });
});

test("falls back to the address the request was served on", async () => {
  await withSettings({}, () => {
    assert.equal(
      passwordResetBaseUrl("https://served-on.example"),
      "https://served-on.example",
    );
  });
});

// ---- the two handlers, run for real ----
// A handler resolves its imports through the `@/` alias and opens the database
// connection while it loads, so it cannot be imported as it is. A module hook
// maps the alias to files and swaps the database and the mail module for
// stand-ins: nothing is sent and nothing is reached. The hook exists from
// Node 22.15; the typings installed here are older, so its shape is written out.

type ModuleHooks = {
  resolve(
    specifier: string,
    context: object,
    nextResolve: (specifier: string, context: object) => { url: string },
  ): { url: string; shortCircuit?: boolean };
  load(
    url: string,
    context: object,
    nextLoad: (
      url: string,
      context: object,
    ) => { format: string; source: string },
  ): { format: string; source: string; shortCircuit?: boolean };
};

const frontend = fileURLToPath(new URL("..", import.meta.url));
const STUB = "test-stub:";
const mailModule = pathToFileURL(
  path.join(frontend, "lib/services/emailService.ts"),
).href;

/** A mail the stand-in was asked to send. */
type Mail = { to: string; subject: string; html: string };

const { registerHooks } = nodeModule as unknown as {
  registerHooks: (hooks: ModuleHooks) => void;
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@supabase/supabase-js") {
      return { url: `${STUB}supabase`, shortCircuit: true };
    }
    if (specifier === "next/server") {
      // `next` ships no export map, so Node does not find the file on its own.
      const file = path.join(frontend, "node_modules/next/server.js");
      return { url: pathToFileURL(file).href, shortCircuit: true };
    }
    if (specifier.startsWith("@/")) {
      const base = path.join(frontend, specifier.slice(2));
      const file = [`${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")]
        .find((candidate) => existsSync(candidate));
      assert.ok(file, `${specifier} is not a file under the alias`);
      return { url: pathToFileURL(file).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === `${STUB}supabase`) {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export function createClient() {
            return {
              from() {
                return {
                  select() { return this; },
                  eq() { return this; },
                  single: async () => ({
                    data: { id: "staff-1", email: "staff@example.com", role: "owner", status: "active", phone: null },
                    error: null,
                  }),
                  update() { return { eq: async () => ({ error: null }) }; },
                };
              },
            };
          }
        `,
      };
    }
    if (url === mailModule) {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export const mailed = [];
          export async function sendEmail(message) { mailed.push(message); return true; }
        `,
      };
    }
    return nextLoad(url, context);
  },
});

const mail = (await import(mailModule)) as { mailed: Mail[] };
const { NextRequest: makeRequest } = await import("next/server");

/** The link in the last mail the stand-in was asked to send. */
function mailedLink(): string {
  const html = mail.mailed.at(-1)?.html ?? "";
  const href = html.match(/href="([^"]+)"/)?.[1];
  assert.ok(href, "the mail carries a link");
  return href;
}

for (const role of ["owner", "manager"]) {
  const handler = async () => {
    const route = pathToFileURL(
      path.join(frontend, "app/api", role, "forgot-password/route.ts"),
    ).href;
    const { POST } = (await import(route)) as {
      POST: (request: NextRequest) => Promise<Response>;
    };
    return POST;
  };

  test(`${role} forgot-password keeps the link on the address the app was asked on`, async () => {
    await withSettings({}, async () => {
      const request = new makeRequest(
        `https://app.example/api/${role}/forgot-password`,
        {
          method: "POST",
          headers: {
            origin: "https://other.example",
            referer: "https://other.example/",
            host: "other.example",
            "x-forwarded-host": "other.example",
          },
          body: JSON.stringify({ email: "staff@example.com" }),
        },
      );
      // The request really says it came from somewhere else.
      assert.equal(request.headers.get("origin"), "https://other.example");
      assert.equal(request.headers.get("host"), "other.example");

      const response = await (await handler())(request);

      assert.equal(response.status, 200);
      assert.equal(new URL(mailedLink()).origin, "https://app.example");
    });
  });

  test(`${role} forgot-password puts the configured address in the link`, async () => {
    await withSettings({ NEXT_PUBLIC_APP_URL: "https://pos.example.com/" }, async () => {
      const request = new makeRequest(
        `https://app.example/api/${role}/forgot-password`,
        {
          method: "POST",
          body: JSON.stringify({ email: "staff@example.com" }),
        },
      );

      const response = await (await handler())(request);

      assert.equal(response.status, 200);
      assert.ok(
        mailedLink().startsWith(
          `https://pos.example.com/${role}/reset-password?token=`,
        ),
      );
    });
  });
}
