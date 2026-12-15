import { NextResponse, type NextRequest } from "next/server";
import { newNonce, signState } from "@market-outreach/core";
import { isDemoMode } from "../../../../../lib/demo";
import { getSalesContext } from "../../../../../lib/salesData";
import { OAUTH_COOKIE_PREFIX, appOrigin, cookieOptions, stateSecret } from "../../../../../lib/oauth";

/**
 * Starts Facebook Login for connecting the owner's Instagram professional
 * account. Protected by the session middleware like every page; the state is
 * signed and bound to a cookie so the callback cannot be forged.
 */
export const dynamic = "force-dynamic";

function back(request: NextRequest, message: string): NextResponse {
  const url = new URL("/sales/instagram", request.url);
  url.searchParams.set("notice", message);
  url.searchParams.set("tone", "error");
  return NextResponse.redirect(url);
}

export async function GET(request: NextRequest) {
  if (isDemoMode) return back(request, "This is the read-only demo; nothing can be connected.");
  const ctx = await getSalesContext();
  const secret = stateSecret();
  if (!ctx.meta) return back(request, `Set ${ctx.metaMissing.join(" and ")} first (see the setup steps below).`);
  if (!ctx.box) return back(request, "Set SALES_TOKEN_ENCRYPTION_KEY first, so the Instagram token can be stored encrypted.");
  if (!secret) return back(request, "SESSION_SECRET is not set, so the sign-in cannot be protected.");

  const nonce = newNonce();
  const state = signState(secret, { provider: "instagram", nonce, expiresAt: Date.now() + 10 * 60_000 });
  const redirectUri = `${appOrigin(request)}/api/integrations/instagram/callback`;
  const response = NextResponse.redirect(ctx.meta.authorizeUrl(redirectUri, state));
  response.cookies.set(`${OAUTH_COOKIE_PREFIX}instagram`, nonce, cookieOptions(600));
  return response;
}
