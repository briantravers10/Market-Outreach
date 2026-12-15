import "server-only";
import type { NextRequest } from "next/server";

/**
 * Shared helpers for the OAuth connect flows (Instagram now; Gmail and Outlook
 * use the same pattern).
 */

export const OAUTH_COOKIE_PREFIX = "mo_oauth_";

/** The secret OAuth state is signed with: the session secret, which every authenticated deployment has. */
export function stateSecret(): string | null {
  return process.env.SESSION_SECRET?.trim() || null;
}

/**
 * The public origin used in redirect URIs. Set SALES_APP_URL when the app sits
 * behind a custom domain, so the URI registered with the provider matches
 * exactly what is sent.
 */
export function appOrigin(request: NextRequest): string {
  const configured = process.env.SALES_APP_URL?.trim().replace(/\/$/, "");
  return configured || request.nextUrl.origin;
}

export function cookieOptions(maxAgeSeconds: number) {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax" as const,
    path: "/api/integrations",
    maxAge: maxAgeSeconds,
  };
}
