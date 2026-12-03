import { NextResponse, type NextRequest } from "next/server";
import { mailboxConfigFromEnv, newNonce, oauthFor, signState, type MailboxProvider } from "@market-outreach/core";
import { isDemoMode } from "../../../../../../lib/demo";
import { getSalesContext } from "../../../../../../lib/salesData";
import { OAUTH_COOKIE_PREFIX, appOrigin, cookieOptions, stateSecret } from "../../../../../../lib/oauth";

/**
 * Starts Google or Microsoft sign-in for connecting a mailbox. Protected by the
 * session middleware; the state is signed and bound to a cookie so the
 * callback cannot be forged.
 */
export const dynamic = "force-dynamic";

function back(request: NextRequest, message: string): NextResponse {
  const url = new URL("/sales/inbox", request.url);
  url.searchParams.set("notice", message);
  url.searchParams.set("tone", "error");
  return NextResponse.redirect(url);
}

export async function GET(request: NextRequest, { params }: { params: Promise<{ provider: string }> }) {
  const { provider: raw } = await params;
  if (raw !== "gmail" && raw !== "outlook") return back(request, "Unknown mailbox provider.");
  const provider: MailboxProvider = raw;
  if (isDemoMode) return back(request, "This is the read-only demo; nothing can be connected.");
  const ctx = await getSalesContext();
  const { missing } = mailboxConfigFromEnv(provider, ctx.env);
  const oauth = oauthFor(provider, { env: ctx.env });
  const secret = stateSecret();
  if (!oauth) return back(request, `Set ${missing.join(" and ")} first (see the setup steps on this page).`);
  if (!ctx.box) return back(request, "Set SALES_TOKEN_ENCRYPTION_KEY first, so the mailbox token can be stored encrypted.");
  if (!secret) return back(request, "SESSION_SECRET is not set, so the sign-in cannot be protected.");

  const nonce = newNonce();
  const state = signState(secret, { provider, nonce, expiresAt: Date.now() + 10 * 60_000 });
  const redirectUri = `${appOrigin(request)}/api/integrations/mail/${provider}/callback`;
  const response = NextResponse.redirect(oauth.authorizeUrl(redirectUri, state));
  response.cookies.set(`${OAUTH_COOKIE_PREFIX}${provider}`, nonce, cookieOptions(600));
  return response;
}
