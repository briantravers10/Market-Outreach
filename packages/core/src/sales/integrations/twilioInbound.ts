import { createHmac, timingSafeEqual } from "node:crypto";
import type { CommsService } from "../../comms/commsService";
import type { Repositories } from "../../types";
import type { SalesQueue } from "../queue/salesQueue";
import { logSalesActivity, normalizePhone } from "../util";

/**
 * Incoming texts from Twilio's messaging webhook.
 *
 * Twilio signs every request: HMAC-SHA1 over the full URL followed by each
 * POST parameter name and value, sorted by name, keyed with the auth token,
 * base64-encoded, in X-Twilio-Signature. A request that fails the check is
 * refused before anything is stored.
 */

export function twilioSignature(authToken: string, url: string, params: Record<string, string>): string {
  const data = Object.keys(params)
    .sort()
    .reduce((acc, key) => acc + key + params[key], url);
  return createHmac("sha1", authToken).update(Buffer.from(data, "utf8")).digest("base64");
}

export function verifyTwilioSignature(authToken: string, url: string, params: Record<string, string>, provided: string | null): boolean {
  if (!provided) return false;
  const expected = Buffer.from(twilioSignature(authToken, url, params));
  const given = Buffer.from(provided);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export interface TwilioInboundResult {
  stored: boolean;
  communicationId: string | null;
  message: string;
}

/** Records one incoming text and queues a draft reply. Idempotent on MessageSid (Twilio retries). */
export async function recordTwilioInbound(
  deps: { repos: Repositories; comms: CommsService; queue: SalesQueue; now?: () => Date },
  params: Record<string, string>
): Promise<TwilioInboundResult> {
  const now = deps.now ?? (() => new Date());
  const sid = params.MessageSid ?? params.SmsSid ?? "";
  const from = params.From ? normalizePhone(params.From) : "";
  const body = (params.Body ?? "").slice(0, 5000);
  if (!sid || !from) return { stored: false, communicationId: null, message: "Missing MessageSid or From." };
  if (await deps.repos.sales.messageMeta.findByExternal("twilio", sid)) return { stored: false, communicationId: null, message: "Already recorded." };

  const inbound = await deps.comms.recordInbound({
    channel: "sms",
    from,
    body: body || "(empty message — it may have been a picture)",
    providerMessageId: sid,
    provider: "twilio",
  });
  const leads = await deps.repos.sales.leads.findByPhoneDigits(from.replace(/\D/g, "").slice(-10));
  if (leads.length === 1) {
    await deps.repos.communications.update({ ...inbound, leadId: leads[0].id, businessName: leads[0].businessName });
  }
  await deps.repos.sales.messageMeta.upsert({
    communicationId: inbound.id,
    threadKey: `sms:${from}`,
    mailboxAccountId: null,
    provider: "twilio",
    externalId: sid,
    externalThreadId: null,
    rfcMessageId: null,
    createdAt: now().toISOString(),
  });
  await deps.queue.enqueue("generate_draft", { communicationId: inbound.id }, { dedupeKey: `draft:${inbound.id}`, priority: 3 });
  await logSalesActivity(deps.repos.sales.activity, "system", "sms_received", `Text from ${leads.length === 1 ? leads[0].businessName : from} read in and queued for a draft.`, { now });
  return { stored: true, communicationId: inbound.id, message: "Stored." };
}
