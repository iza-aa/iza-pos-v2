import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { passwordResetBaseUrl } from "../lib/security/passwordResetLink.ts";

const SETTINGS = ["NEXT_PUBLIC_APP_URL", "NEXT_PUBLIC_SITE_URL"] as const;

/** Runs `run` with only the given address settings, and puts the old ones back. */
function withSettings(
  values: Partial<Record<(typeof SETTINGS)[number], string>>,
  run: () => void,
) {
  const saved = SETTINGS.map((name) => [name, process.env[name]] as const);
  for (const name of SETTINGS) delete process.env[name];
  Object.assign(process.env, values);
  try {
    run();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test("builds the address from configuration and drops its trailing slash", () => {
  withSettings({ NEXT_PUBLIC_APP_URL: "https://pos.example.com/" }, () => {
    assert.equal(
      passwordResetBaseUrl("https://served-on.example"),
      "https://pos.example.com",
    );
  });
});

test("reads the second setting when the first is unset", () => {
  withSettings({ NEXT_PUBLIC_SITE_URL: "https://pos.example.com" }, () => {
    assert.equal(
      passwordResetBaseUrl("https://served-on.example"),
      "https://pos.example.com",
    );
  });
});

test("ignores a configured address that has no protocol", () => {
  withSettings({ NEXT_PUBLIC_APP_URL: "pos.example.com" }, () => {
    assert.equal(
      passwordResetBaseUrl("https://served-on.example"),
      "https://served-on.example",
    );
  });
});

test("falls back to the address the request was served on", () => {
  withSettings({}, () => {
    assert.equal(passwordResetBaseUrl("http://localhost:3000"), "http://localhost:3000");
  });
});

const handlers = [
  "../app/api/owner/forgot-password/route.ts",
  "../app/api/manager/forgot-password/route.ts",
];

for (const path of handlers) {
  test(`${path} builds the reset link without the Origin header`, () => {
    // The handlers cannot be loaded here: they resolve imports through the `@/`
    // alias and open the database connection while loading. So the check is made
    // on the source. The link has to come from passwordResetBaseUrl, and the
    // Origin header, which carries the address of whatever page sent the
    // request, must not be read.
    const source = readFileSync(new URL(path, import.meta.url), "utf8");

    assert.doesNotMatch(source, /headers\.get\(\s*["']origin["']\s*\)/);
    assert.match(source, /passwordResetBaseUrl\(/);
  });
}
