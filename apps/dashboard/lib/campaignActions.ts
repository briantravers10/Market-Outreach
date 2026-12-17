"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { DEFAULT_VARIANTS, SENDER_ADDRESS_KEY, errorMessage, type CampaignSettings } from "@market-outreach/core";
import { getCurrentUser } from "./authActions";
import { isDemoMode } from "./demo";
import { getSalesContext } from "./salesData";

/**
 * Server actions for email campaigns. Each re-checks demo mode on the server
 * and reports what happened through the URL, so the page shows the outcome,
 * refusals included.
 */

const DEMO_MESSAGE = "This is the read-only demo; nothing can be changed here.";
const LIST = "/sales/campaigns";

function str(form: FormData, key: string): string {
  const value = form.get(key);
  return typeof value === "string" ? value.trim() : "";
}

function num(form: FormData, key: string): number | undefined {
  const raw = str(form, key);
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

async function actor(): Promise<string> {
  return (await getCurrentUser())?.email ?? "owner";
}

function campaignPath(id: string): string {
  return /^[0-9a-f-]{36}$/i.test(id) ? `${LIST}/${id}` : LIST;
}

function done(pathname: string, ok: boolean, message: string): never {
  revalidatePath(pathname);
  const params = new URLSearchParams({ notice: message.slice(0, 400), tone: ok ? "ok" : "error" });
  redirect(`${pathname}?${params.toString()}`);
}

export async function createCampaignAction(form: FormData): Promise<void> {
  if (isDemoMode) done(LIST, false, DEMO_MESSAGE);
  const variants = [0, 1, 2]
    .map((i) => ({ name: str(form, `variant${i}Name`), approach: str(form, `variant${i}Approach`) }))
    .filter((v) => v.name && v.approach);
  const settings: Partial<CampaignSettings> = {
    dailyLimit: num(form, "dailyLimit"),
    startHour: num(form, "startHour"),
    endHour: num(form, "endHour"),
    weekdaysOnly: form.get("weekdaysOnly") === "on",
    followUpDays: form.get("followUp") === "on" ? (num(form, "followUpDays") ?? 4) : null,
  };
  for (const key of Object.keys(settings) as Array<keyof CampaignSettings>) if (settings[key] === undefined) delete settings[key];
  let result;
  try {
    const ctx = await getSalesContext();
    result = await ctx.campaigns.create({
      name: str(form, "name") || null,
      audience: {
        size: num(form, "size") ?? 50,
        city: str(form, "city") || null,
        industry: str(form, "industry") || null,
        minScore: num(form, "minScore") ?? null,
      },
      variants: variants.length ? variants : DEFAULT_VARIANTS,
      settings,
      createdBy: await actor(),
    });
  } catch (error) {
    done(LIST, false, errorMessage(error));
  }
  done(result.ok && result.campaign ? campaignPath(result.campaign.id) : LIST, result.ok, result.message);
}

export async function approveCampaignEmailsAction(form: FormData): Promise<void> {
  const id = str(form, "campaignId");
  const back = campaignPath(id);
  if (isDemoMode) done(back, false, DEMO_MESSAGE);
  const all = str(form, "scope") === "all";
  const selected = form.getAll("draftId").filter((v): v is string => typeof v === "string" && v.length > 0);
  if (!all && selected.length === 0) done(back, false, "Tick the emails you want to approve first.");
  const ctx = await getSalesContext();
  const result = await ctx.campaigns.approve(id, {
    by: await actor(),
    draftIds: all ? null : selected,
    acknowledged: form.get("acknowledged") === "on",
  });
  done(back, result.ok, result.message);
}

export async function unapproveCampaignEmailAction(form: FormData): Promise<void> {
  const back = campaignPath(str(form, "campaignId"));
  if (isDemoMode) done(back, false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  const ok = await ctx.campaigns.unapprove(str(form, "draftId"));
  done(back, ok, ok ? "Approval taken back. It will not be sent until you approve it again." : "That email has already gone.");
}

export async function removeCampaignEmailAction(form: FormData): Promise<void> {
  const back = campaignPath(str(form, "campaignId"));
  if (isDemoMode) done(back, false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  const ok = await ctx.campaigns.remove(str(form, "draftId"), await actor());
  done(back, ok, ok ? "Removed. That business will not get this email." : "That email has already gone.");
}

/** Saves edits to one email. An approved email goes back to waiting: the new words have not been approved. */
export async function editCampaignEmailAction(form: FormData): Promise<void> {
  const back = campaignPath(str(form, "campaignId"));
  if (isDemoMode) done(back, false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  const draftId = str(form, "draftId");
  await ctx.campaigns.unapprove(draftId);
  const result = await ctx.approvals.saveEdits(draftId, { by: await actor(), body: str(form, "body"), subject: str(form, "subject") || null });
  done(back, result.ok, result.ok ? "Saved. Approve it when you're happy." : result.message);
}

/** Sends one campaign email to the owner's own mailbox, so they see how it arrives. */
export async function sendCampaignTestAction(form: FormData): Promise<void> {
  const back = campaignPath(str(form, "campaignId"));
  if (isDemoMode) done(back, false, DEMO_MESSAGE);
  let result: { ok: boolean; message: string };
  try {
    const ctx = await getSalesContext();
    result = await ctx.approvals.sendTestToSelf(str(form, "draftId"), { by: await actor() });
  } catch (error) {
    result = { ok: false, message: `The test could not be sent: ${errorMessage(error)}` };
  }
  done(back, result.ok, result.message);
}

export async function setCampaignStatusAction(form: FormData): Promise<void> {
  const id = str(form, "campaignId");
  const back = campaignPath(id);
  if (isDemoMode) done(back, false, DEMO_MESSAGE);
  const status = str(form, "status");
  if (status !== "paused" && status !== "sending" && status !== "cancelled") done(back, false, "Unknown action.");
  const ctx = await getSalesContext();
  const result = await ctx.campaigns.setStatus(id, status as "paused" | "sending" | "cancelled", await actor());
  done(back, result.ok, result.message);
}

export async function writeCampaignReportAction(form: FormData): Promise<void> {
  const id = str(form, "campaignId");
  const back = campaignPath(id);
  if (isDemoMode) done(back, false, DEMO_MESSAGE);
  let result;
  try {
    const ctx = await getSalesContext();
    result = await ctx.campaigns.writeReport(id);
  } catch (error) {
    done(back, false, `The report could not be written: ${errorMessage(error)}`);
  }
  done(back, result.ok, result.message);
}

export async function acceptCampaignRoundAction(form: FormData): Promise<void> {
  const back = campaignPath(str(form, "campaignId"));
  if (isDemoMode) done(back, false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  const result = await ctx.campaigns.acceptRound(str(form, "proposalId"), { by: await actor(), size: num(form, "size") });
  done(result.ok && result.campaign ? campaignPath(result.campaign.id) : back, result.ok, result.message);
}

export async function dismissCampaignRoundAction(form: FormData): Promise<void> {
  const back = campaignPath(str(form, "campaignId"));
  if (isDemoMode) done(back, false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  const ok = await ctx.campaigns.dismissRound(str(form, "proposalId"), await actor());
  done(back, ok, ok ? "Dismissed." : "That suggestion was already decided.");
}

export async function setSenderAddressAction(form: FormData): Promise<void> {
  if (isDemoMode) done(LIST, false, DEMO_MESSAGE);
  const address = str(form, "address").slice(0, 300);
  const ctx = await getSalesContext();
  await ctx.repos.settings.set(SENDER_ADDRESS_KEY, address);
  const filled = address ? await ctx.campaigns.fillSenderAddress(address) : 0;
  const extra = filled > 0 ? ` Added it to ${filled} email${filled === 1 ? "" : "s"} already written; approve them again if they were approved.` : "";
  done(LIST, true, address ? `Saved. It goes under every campaign email.${extra}` : "Cleared. Campaign emails will not send until an address is set.");
}
