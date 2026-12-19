/**
 * Base address for a link the app hands to a user outside the app, such as the
 * one in a password-reset email.
 *
 * The address comes from configuration: NEXT_PUBLIC_APP_URL, or else
 * NEXT_PUBLIC_SITE_URL, the first of the two that is set with a protocol. A
 * setting that is set while the build runs is written into the build; one that
 * is missing then is read from the environment while the app runs. So a
 * deployment sets it before it builds.
 *
 * Without them it is the origin Next.js gives the request. Under `next start`
 * that is the server's own address, good enough for local development and
 * nothing else, so a deployment sets one of the two.
 *
 * The Origin header is left alone on purpose: a browser fills it with the
 * address of whichever page made the request, so a page on another site would
 * otherwise choose where the emailed link points.
 */
export function passwordResetBaseUrl(requestOrigin: string): string {
  const configured = [
    process.env.NEXT_PUBLIC_APP_URL,
    process.env.NEXT_PUBLIC_SITE_URL,
  ]
    .map((value) => (value ?? "").trim())
    .find((value) => /^https?:\/\//i.test(value));

  const base = configured ?? requestOrigin;
  return base.replace(/\/+$/, "");
}
