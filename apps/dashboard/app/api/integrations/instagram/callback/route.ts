import { NextResponse, type NextRequest } from "next/server";
import { connectInstagram, errorMessage, explainMetaError, verifyState } from "@market-outreach/core";
import { isDemoMode } from "../../../../../lib/demo";
import { getSalesContext } from "../../../../../lib/salesData";
import { OAUTH_COOKIE_PREFIX, appOrigin, stateSecret } from "../../../../../lib/oauth";

/** Facebook Login returns here. Verifies the state, exchanges the code, stores the token encrypted. */
export const dynamic = "force-dynamic";

function finish(request: NextRequest, ok: boolean, message: string): NextResponse {
  const url = new URL("/sales/instagram", request.url);
  url.searchParams.set("notice", message.slice(0, 400));
  url.searchParams.set("tone", ok ? "ok" : "error");
  const response = NextResponse.redirect(url);
  response.cookies.delete({ name: `${OAUTH_COOKIE_PREFIX}instagram`, path: "/api/integrations" });
  return response;
}

export async function GET(request: NextRequest) {
  if (isDemoMode) return finish(request, false, "This is the read-only demo; nothing can be connected.");
  const params = request.nextUrl.searchParams;
  const secret = stateSecret();
  const nonce = request.cookies.get(`${OAUTH_COOKIE_PREFIX}instagram`)?.value;
  if (!secret || !verifyState(secret, params.get("state"), { provider: "instagram", nonce })) {
    return finish(request, false, "The sign-in could not be verified (it expired or did not start here). Try connecting again.");
  }
  if (params.get("error")) {
    return finish(request, false, `Facebook did not connect: ${params.get("error_description") ?? params.get("error")}.`);
  }
  const code = params.get("code");
  if (!code) return finish(request, false, "Facebook returned no authorisation code. Try again.");

  const ctx = await getSalesContext();
  if (!ctx.meta || !ctx.box) return finish(request, false, "Instagram is not configured on this deployment.");
  try {
    const { account, syncsQueued } = await connectInstagram({
      repos: ctx.repos.sales,
      client: ctx.meta,
      box: ctx.box,
      training: ctx.training,
      code,
      redirectUri: `${appOrigin(request)}/api/integrations/instagram/callback`,
    });
    return finish(
      request,
      true,
      `Connected ${account.displayName ?? "your Instagram account"}.` + (syncsQueued ? ` ${syncsQueued} account(s) queued to sync.` : "")
    );
  } catch (error) {
    return finish(request, false, explainMetaError(error) || errorMessage(error));
  }
}
