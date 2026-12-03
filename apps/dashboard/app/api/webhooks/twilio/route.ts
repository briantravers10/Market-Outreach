import { NextResponse, type NextRequest } from "next/server";
import { recordTwilioInbound, verifyTwilioSignature } from "@market-outreach/core";
import { isDemoMode } from "../../../../lib/demo";
import { getSalesContext } from "../../../../lib/salesData";

/**
 * Twilio's "A message comes in" webhook.
 *
 * Bypasses the session middleware (Twilio has no cookie) and authenticates
 * instead by X-Twilio-Signature, computed with TWILIO_AUTH_TOKEN over the
 * exact public URL Twilio called. Set SALES_APP_URL when the app sits behind
 * a custom domain, so the URL checked is the one configured in Twilio.
 *
 * It only records the text and queues a draft. It never replies by itself:
 * the TwiML response is empty.
 */
export const dynamic = "force-dynamic";

const EMPTY_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response></Response>';

function publicUrl(request: NextRequest): string {
  const configured = process.env.SALES_APP_URL?.trim().replace(/\/$/, "");
  return configured ? `${configured}${request.nextUrl.pathname}${request.nextUrl.search}` : request.url;
}

export async function POST(request: NextRequest) {
  const token = process.env.TWILIO_AUTH_TOKEN?.trim();
  if (!token) return new NextResponse("TWILIO_AUTH_TOKEN is not configured.", { status: 503 });
  if (isDemoMode) return new NextResponse("Read-only demo.", { status: 503 });

  const form = await request.formData();
  const params: Record<string, string> = {};
  for (const [key, value] of form.entries()) if (typeof value === "string") params[key] = value;
  if (!verifyTwilioSignature(token, publicUrl(request), params, request.headers.get("x-twilio-signature"))) {
    return new NextResponse("Invalid signature.", { status: 403 });
  }
  // Only texts to our own number are accepted.
  const ours = process.env.TWILIO_FROM_NUMBER?.replace(/[^\d+]/g, "");
  if (ours && params.To && params.To.replace(/[^\d+]/g, "") !== ours) {
    return new NextResponse(EMPTY_TWIML, { status: 200, headers: { "content-type": "text/xml" } });
  }

  const ctx = await getSalesContext();
  await recordTwilioInbound({ repos: ctx.repos, comms: ctx.comms, queue: ctx.queue }, params);
  return new NextResponse(EMPTY_TWIML, { status: 200, headers: { "content-type": "text/xml" } });
}
