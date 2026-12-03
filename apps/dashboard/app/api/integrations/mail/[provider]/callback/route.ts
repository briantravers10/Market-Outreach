import { NextResponse, type NextRequest } from "next/server";
import { connectMailbox, errorMessage, verifyState, type MailboxProvider } from "@market-outreach/core";
import { isDemoMode } from "../../../../../../lib/demo";
import { getSalesContext } from "../../../../../../lib/salesData";
import { OAUTH_COOKIE_PREFIX, appOrigin, stateSecret } from "../../../../../../lib/oauth";

/** Google / Microsoft return here. Verifies the state, exchanges the code, stores the tokens encrypted. */
export const dynamic = "force-dynamic";

function finish(request: NextRequest, provider: string, ok: boolean, message: string): NextResponse {
  const url = new URL("/sales/inbox", request.url);
  url.searchParams.set("notice", message.slice(0, 400));
  url.searchParams.set("tone", ok ? "ok" : "error");
  const response = NextResponse.redirect(url);
  response.cookies.delete({ name: `${OAUTH_COOKIE_PREFIX}${provider}`, path: "/api/integrations" });
  return response;
}

export async function GET(request: NextRequest, { params }: { params: Promise<{ provider: string }> }) {
  const { provider: raw } = await params;
  if (raw !== "gmail" && raw !== "outlook") return finish(request, "mail", false, "Unknown mailbox provider.");
  const provider: MailboxProvider = raw;
  const label = provider === "gmail" ? "Google" : "Microsoft";
  if (isDemoMode) return finish(request, provider, false, "This is the read-only demo; nothing can be connected.");
  const search = request.nextUrl.searchParams;
  const secret = stateSecret();
  const nonce = request.cookies.get(`${OAUTH_COOKIE_PREFIX}${provider}`)?.value;
  if (!secret || !verifyState(secret, search.get("state"), { provider, nonce })) {
    return finish(request, provider, false, "The sign-in could not be verified (it expired or did not start here). Try connecting again.");
  }
  if (search.get("error")) {
    return finish(request, provider, false, `${label} did not connect: ${search.get("error_description") ?? search.get("error")}.`);
  }
  const code = search.get("code");
  if (!code) return finish(request, provider, false, `${label} returned no authorisation code. Try again.`);

  const ctx = await getSalesContext();
  try {
    const account = await connectMailbox(
      { repos: ctx.repos, box: ctx.box, env: ctx.env, queue: ctx.queue },
      provider,
      code,
      `${appOrigin(request)}/api/integrations/mail/${provider}/callback`
    );
    return finish(request, provider, true, `Connected ${account.accountEmail}. Replies from leads will appear here as drafts; nothing is sent without you.`);
  } catch (error) {
    return finish(request, provider, false, errorMessage(error));
  }
}
