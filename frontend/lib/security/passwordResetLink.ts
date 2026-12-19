/**
 * Base address for a link the app hands to a user outside the app, such as the
 * one in a password-reset email.
 *
 * The address comes from configuration (NEXT_PUBLIC_APP_URL, or else
 * NEXT_PUBLIC_SITE_URL). Without it, it is the address the request was served
 * on, which the platform in front of the app sets. The Origin header is left
 * alone on purpose: a browser fills it with the address of whichever page made
 * the request, so a page on another site would otherwise choose where the
 * emailed link points.
 */
export function passwordResetBaseUrl(requestOrigin: string): string {
  const configured = (
    process.env.NEXT_PUBLIC_APP_URL ||
    process.env.NEXT_PUBLIC_SITE_URL ||
    ""
  ).trim();

  const base = /^https?:\/\//i.test(configured) ? configured : requestOrigin;
  return base.replace(/\/+$/, "");
}
