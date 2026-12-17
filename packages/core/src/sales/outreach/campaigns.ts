import { randomUUID } from "node:crypto";
import type { CommsService } from "../../comms/commsService";
import type { Lead, Repositories } from "../../types";
import type { AiGateway } from "../ai/gateway";
import { shownDraftHash, type ApprovalService } from "../agent/approval";
import type { DraftService } from "../agent/drafts";
import type { ResponseAgent } from "../agent/responseAgent";
import type { SalesQueue } from "../queue/salesQueue";
import type {
  CampaignAudience,
  CampaignMessage,
  CampaignSettings,
  CampaignVariant,
  LeadSnapshot,
  OutreachCampaign,
  SalesDraft,
  SalesOutcome,
} from "../types";
import { errorMessage, logSalesActivity, normalizeAddress, UNTRUSTED_CONTENT_RULE } from "../util";

/**
 * Email campaigns: first contact with many leads at once, written in two or
 * three versions so the versions can be compared.
 *
 *   pick leads ─► write one email each (background) ─► owner approves
 *        ─► sent from the owner's mailbox, spaced out, within a daily limit
 *        ─► replies are scored per version ─► report ─► owner approves the next round
 *
 * Nothing here sends without an approval the owner gave for exactly those
 * words. Opt-outs are checked when the lead is picked, when the email is
 * written and again at the moment of sending.
 */

/** Settings key: the postal address printed under every campaign email (CAN-SPAM requires one). */
export const SENDER_ADDRESS_KEY = "sales_sender_postal_address";

export const MAX_CAMPAIGN_SIZE = 200;

export const DEFAULT_CAMPAIGN_SETTINGS: CampaignSettings = {
  dailyLimit: 30,
  startHour: 9,
  endHour: 17,
  weekdaysOnly: true,
  timeZone: "America/New_York",
  followUpDays: 4,
};

export const DEFAULT_VARIANTS: CampaignVariant[] = [
  {
    key: "A",
    name: "Short question",
    approach:
      "Ask one simple, genuine question about how they take bookings today, based on what our research found. No feature list. End by asking whether making that easier is something they would want to hear about.",
  },
  {
    key: "B",
    name: "Their likely problem",
    approach:
      "Name the specific gap our research found (for example no online booking, or bookings by phone only) and say in one sentence how Trellis helps with exactly that. Offer to show them.",
  },
  {
    key: "C",
    name: "Quick demo offer",
    approach:
      "Lead with a short, specific offer to show them Trellis in a 10-minute call, framed around the time it saves on bookings. Make it easy to say yes or no.",
  },
];

/** Sends before a version's numbers mean anything. Below this the report says "not enough data yet". */
export const MIN_SENT_PER_VERSION = 30;

export interface CampaignCrm {
  /** Adds or updates the lead in the CRM (organisation, person, deal). */
  pushLead(lead: Lead): Promise<unknown>;
  logCall(leadId: string, detail: { subject: string; note?: string | null; type?: "call" | "meeting" | "email" | "task" }): Promise<{ logged: boolean; reason: string }>;
  getRecords(leadId: string): Promise<Array<{ externalDealId: string | null }>>;
  /** "open" | "won" | "lost" | …, or null when it cannot be read. */
  dealStatus(dealId: string): Promise<string | null>;
}

export interface CampaignServiceDeps {
  repos: Repositories;
  drafts: DraftService;
  approvals: ApprovalService;
  comms: CommsService;
  queue: SalesQueue;
  agent: ResponseAgent | null;
  gateway: AiGateway;
  crm?: CampaignCrm | null;
  now?: () => Date;
  /** For tests: deterministic shuffling. */
  random?: () => number;
}

export interface CreateCampaignInput {
  name?: string | null;
  audience: Partial<CampaignAudience> & { size: number };
  variants?: Array<Pick<CampaignVariant, "name" | "approach">> | null;
  settings?: Partial<CampaignSettings> | null;
  createdBy: string;
  previousCampaignId?: string | null;
  round?: number;
}

export interface VariantResult {
  key: string;
  name: string;
  approach: string;
  written: number;
  waiting: number;
  approved: number;
  sent: number;
  replied: number;
  positive: number;
  negative: number;
  optedOut: number;
  meetings: number;
  demos: number;
  won: number;
  replyRate: number | null;
  positiveRate: number | null;
  enoughData: boolean;
}

export interface EmailCampaignResults {
  campaign: OutreachCampaign;
  variants: VariantResult[];
  totals: Omit<VariantResult, "key" | "name" | "approach" | "enoughData">;
  /** Plain words, e.g. "B is ahead on positive replies, but not by enough to be sure yet." */
  verdict: string;
  leaderKey: string | null;
  confident: boolean;
}

export interface EmailCampaignProgress {
  planned: number;
  written: number;
  waiting: number;
  approved: number;
  sent: number;
  failed: number;
  removed: number;
}

export type EmailCampaignResult = { ok: true; campaign: OutreachCampaign; message: string } | { ok: false; campaign: OutreachCampaign | null; message: string };

const ONE_DAY = 24 * 3600_000;

function clamp(n: unknown, min: number, max: number, fallback: number): number {
  const v = typeof n === "number" ? n : Number(n);
  if (!Number.isFinite(v)) return fallback;
  return Math.min(max, Math.max(min, Math.round(v)));
}

/** Hour (0–23) and weekday (0 = Sunday) at an instant in a time zone. */
export function localClock(at: Date, timeZone: string): { hour: number; weekday: number } {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", hourCycle: "h23", weekday: "short" }).formatToParts(at);
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? "0") % 24;
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.find((p) => p.type === "weekday")?.value ?? "Sun");
  return { hour, weekday };
}

export function withinSendingWindow(at: Date, settings: CampaignSettings): boolean {
  const { hour, weekday } = localClock(at, settings.timeZone);
  if (settings.weekdaysOnly && (weekday === 0 || weekday === 6)) return false;
  return hour >= settings.startHour && hour < settings.endHour;
}

/** Minimum gap between two campaign emails, so a day's limit is spread over the sending hours. */
export function sendingGapMs(settings: CampaignSettings): number {
  const windowMs = Math.max(1, settings.endHour - settings.startHour) * 3600_000;
  return Math.floor(windowMs / Math.max(1, settings.dailyLimit));
}

/** Stands in for the postal address in emails written before one was set. Never sent. */
export const ADDRESS_PLACEHOLDER = "[your postal address]";
const ADDRESS_WARNING_PREFIX = "No postal address is set";

/** The footer every campaign email carries: who it is from and how to stop. */
export function campaignFooter(postalAddress: string): string {
  return `\n\n--\n${postalAddress.trim()}\nIf you'd rather not hear from me, reply "stop" and I won't email you again.`;
}

/** Whether an email still ends with our footer: the "--" line, an address and the opt-out line. */
export function hasFooter(body: string): boolean {
  const at = body.lastIndexOf("\n\n--\n");
  if (at < 0) return false;
  const footer = body.slice(at + 5);
  const lines = footer.split("\n").map((l) => l.trim()).filter(Boolean);
  return lines.length >= 2 && /reply "stop"/i.test(footer);
}

/**
 * Two-proportion z-score for the leader against the runner-up. Returned so the
 * report can say "ahead" versus "clearly ahead" honestly.
 */
export function zScore(successA: number, totalA: number, successB: number, totalB: number): number {
  if (totalA === 0 || totalB === 0) return 0;
  const pooled = (successA + successB) / (totalA + totalB);
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / totalA + 1 / totalB));
  if (se === 0) return 0;
  return (successA / totalA - successB / totalB) / se;
}

export class CampaignService {
  private readonly now: () => Date;
  private readonly random: () => number;

  constructor(private readonly deps: CampaignServiceDeps) {
    this.now = deps.now ?? (() => new Date());
    this.random = deps.random ?? Math.random;
  }

  private get repos(): Repositories {
    return this.deps.repos;
  }

  private get store() {
    return this.deps.repos.sales.campaigns;
  }

  private async log(action: string, detail: string, campaign: OutreachCampaign | null, level: "info" | "warn" | "error" = "info") {
    await logSalesActivity(this.repos.sales.activity, "system", action, detail, {
      subjectType: "campaign",
      subjectId: campaign?.id,
      level,
      now: this.now,
    });
  }

  // -------------------------------------------------------------------------
  // Creating a campaign
  // -------------------------------------------------------------------------

  /** Whether a lead may get a first email: has an address, never contacted, not opted out. */
  private async eligible(lead: Lead): Promise<boolean> {
    const email = lead.email ? normalizeAddress("email", lead.email) : "";
    if (!email || !email.includes("@")) return false;
    if ((await this.store.messagesForLead(lead.id)).length > 0) return false;
    const snapshot = await this.repos.sales.leads.get(lead.id);
    if (await this.deps.drafts.isOptedOut("email", email, snapshot)) return false;
    const earlier = await this.repos.communications.list({ channel: "email", destination: email, limit: 5 });
    if (earlier.some((c) => c.direction === "outbound" && (c.status === "sent" || c.status === "sending" || c.status === "approved" || c.status === "scheduled"))) return false;
    if (earlier.some((c) => c.direction === "inbound")) return false;
    return true;
  }

  /** How many leads a campaign with this audience could reach right now (capped at what was asked). */
  async preview(audience: Partial<CampaignAudience> & { size: number }): Promise<{ available: number; sample: Lead[] }> {
    const size = clamp(audience.size, 1, MAX_CAMPAIGN_SIZE, 50);
    const picked = await this.pickLeads({ city: audience.city ?? null, industry: audience.industry ?? null, minScore: audience.minScore ?? null, size });
    return { available: picked.length, sample: picked.slice(0, 5) };
  }

  private async pickLeads(audience: CampaignAudience): Promise<Lead[]> {
    const picked: Lead[] = [];
    let offset = 0;
    const page = Math.min(500, audience.size * 3);
    // Walk down the score order until enough eligible leads are found, or a
    // sensible amount has been read (a narrow audience may simply be small).
    while (picked.length < audience.size && offset < 3000) {
      const batch = await this.repos.leads.list({
        city: audience.city ?? undefined,
        industry: audience.industry ?? undefined,
        minScore: audience.minScore ?? undefined,
        hasEmail: true,
        orderBy: "score",
        limit: page,
        offset,
      });
      if (batch.length === 0) break;
      for (const lead of batch) {
        if (picked.length >= audience.size) break;
        if (picked.some((p) => normalizeAddress("email", p.email ?? "") === normalizeAddress("email", lead.email ?? ""))) continue;
        if (await this.eligible(lead)) picked.push(lead);
      }
      offset += batch.length;
    }
    return picked;
  }

  async create(input: CreateCampaignInput): Promise<EmailCampaignResult> {
    const timestamp = this.now().toISOString();
    const audience: CampaignAudience = {
      city: input.audience.city?.trim() || null,
      industry: input.audience.industry?.trim() || null,
      minScore: input.audience.minScore ?? null,
      size: clamp(input.audience.size, 1, MAX_CAMPAIGN_SIZE, 50),
    };
    const given = (input.variants ?? []).filter((v) => v.name.trim() && v.approach.trim()).slice(0, 3);
    const variants: CampaignVariant[] = (given.length ? given : DEFAULT_VARIANTS).map((v, i) => ({
      key: String.fromCharCode(65 + i),
      name: v.name.trim().slice(0, 80),
      approach: v.approach.trim().slice(0, 1500),
    }));
    const s = { ...DEFAULT_CAMPAIGN_SETTINGS, ...(input.settings ?? {}) };
    const settings: CampaignSettings = {
      dailyLimit: clamp(s.dailyLimit, 1, 200, DEFAULT_CAMPAIGN_SETTINGS.dailyLimit),
      startHour: clamp(s.startHour, 0, 23, 9),
      endHour: clamp(s.endHour, 1, 24, 17),
      weekdaysOnly: s.weekdaysOnly !== false,
      timeZone: typeof s.timeZone === "string" && s.timeZone ? s.timeZone : DEFAULT_CAMPAIGN_SETTINGS.timeZone,
      followUpDays: s.followUpDays === null ? null : clamp(s.followUpDays, 1, 30, 4),
    };
    if (settings.endHour <= settings.startHour) return { ok: false, campaign: null, message: "The sending hours must end after they start." };
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: settings.timeZone });
    } catch {
      return { ok: false, campaign: null, message: `"${settings.timeZone}" is not a time zone I recognise.` };
    }
    if (!this.deps.agent) return { ok: false, campaign: null, message: "No AI model is connected, so the emails cannot be written yet." };

    const leads = await this.pickLeads(audience);
    if (leads.length === 0) {
      return { ok: false, campaign: null, message: "No leads match that: none left with an email address who haven't been contacted or opted out." };
    }

    const where = [audience.industry, audience.city].filter(Boolean).join(" in ");
    const campaign: OutreachCampaign = {
      id: randomUUID(),
      name: (input.name?.trim() || `${leads.length} ${where || "top leads"}`).slice(0, 120),
      status: "drafting",
      audience: { ...audience, size: leads.length },
      variants,
      settings,
      round: input.round ?? 1,
      previousCampaignId: input.previousCampaignId ?? null,
      createdBy: input.createdBy,
      note: leads.length < audience.size ? `Only ${leads.length} of the ${audience.size} asked for could be reached.` : null,
      report: null,
      createdAt: timestamp,
      updatedAt: timestamp,
      startedAt: null,
      finishedAt: null,
    };
    await this.store.create(campaign);

    // Balanced random split: shuffle, then deal the versions out in turn.
    const shuffled = [...leads];
    for (let i = shuffled.length - 1; i > 0; i -= 1) {
      const j = Math.floor(this.random() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    for (let i = 0; i < shuffled.length; i += 1) {
      const variantKey = variants[i % variants.length].key;
      await this.deps.queue.enqueue(
        "draft_campaign_email",
        { campaignId: campaign.id, leadId: shuffled[i].id, variantKey },
        { dedupeKey: `campaign:${campaign.id}:${shuffled[i].id}`, priority: 5 }
      );
    }
    await this.log("campaign_created", `Started "${campaign.name}": writing ${leads.length} emails in ${variants.length} version(s).`, campaign);
    return {
      ok: true,
      campaign,
      message: `Writing ${leads.length} emails in ${variants.length} version${variants.length === 1 ? "" : "s"} (${variants.map((v) => `${v.key}: ${v.name}`).join("; ")}). They will appear under Inbox, Campaigns for you to approve. Nothing is sent until you do.`,
    };
  }

  // -------------------------------------------------------------------------
  // Writing the emails (background jobs)
  // -------------------------------------------------------------------------

  /** Writes one campaign email. Called by the `draft_campaign_email` job. */
  async draftEmail(payload: { campaignId: string; leadId: string; variantKey: string; followUpOf?: string | null }): Promise<string> {
    const campaign = await this.store.get(payload.campaignId);
    if (!campaign) return "Campaign no longer exists.";
    if (campaign.status === "cancelled" || campaign.status === "paused") return `Campaign is ${campaign.status}; not written.`;
    const variant = campaign.variants.find((v) => v.key === payload.variantKey);
    if (!variant) return "That version no longer exists.";
    const step = payload.followUpOf ? "follow_up" : "first";
    const existing = (await this.store.messagesForLead(payload.leadId)).filter((m) => m.campaignId === campaign.id && m.step === step);
    if (existing.length > 0) return "Already written.";

    const lead = await this.repos.sales.leads.get(payload.leadId);
    if (!lead?.email) return "Lead has no email address.";
    const email = normalizeAddress("email", lead.email);
    if (await this.deps.drafts.isOptedOut("email", email, lead)) return "Lead has opted out; not written.";
    if (!this.deps.agent) throw new Error("No AI model is connected.");

    let previous: SalesDraft | null = null;
    if (payload.followUpOf) {
      previous = await this.repos.sales.drafts.get(payload.followUpOf);
      if (!previous || previous.status !== "sent") return "The first email was not sent; no follow-up.";
      if (await this.hasReplied(lead.id, previous.recipient)) return "They replied; no follow-up needed.";
    }

    const postal = ((await this.repos.settings.get(SENDER_ADDRESS_KEY)) ?? "").trim();
    const composed = await this.deps.agent.composeOutreach(
      { lead, contactName: null, approach: variant, followUp: previous ? { subject: previous.subject, body: stripFooter(previous.body) } : null },
      `${campaign.id}:${lead.id}`
    );
    const warnings = [...composed.warnings];
    if (!postal) warnings.push(ADDRESS_WARNING_PREFIX + " for the email footer. Add it on the Campaigns page before sending: US law requires one.");
    const body = `${composed.body}${campaignFooter(postal || ADDRESS_PLACEHOLDER)}`;
    const timestamp = this.now().toISOString();
    const communication = await this.deps.comms.draft({
      channel: "email",
      destination: email,
      subject: composed.subject,
      body,
      contactName: null,
      businessName: lead.businessName,
      leadId: lead.id,
    });
    const draft = await this.repos.sales.drafts.create({
      id: randomUUID(),
      communicationId: communication.id,
      inboundCommunicationId: null,
      threadKey: `addr:${email}`,
      leadId: lead.id,
      channel: "email",
      recipient: email,
      recipientName: null,
      businessName: lead.businessName,
      mailboxAccountId: null,
      subject: composed.subject,
      body,
      originalBody: body,
      intent: step === "first" ? "outreach" : "follow_up",
      sentiment: null,
      objections: [],
      buyingSignals: [],
      optOut: false,
      nextAction: "follow_up_later",
      explanation: composed.explanation,
      techniquesUsed: composed.techniques.map((t) => ({ id: t.id, name: t.name, category: t.category, sourceLabel: t.sourceLabel, sourceUrl: t.sourceUrl })),
      productFactsUsed: composed.facts.map((f) => ({ id: f.id, section: f.section, title: f.title })),
      warnings,
      generator: "ai",
      model: composed.model,
      status: "pending",
      feedback: null,
      feedbackNote: null,
      revisionOf: null,
      revisionInstruction: null,
      createdAt: timestamp,
      updatedAt: timestamp,
      decidedAt: null,
      context: {
        campaignId: campaign.id,
        variantKey: variant.key,
        campaignStep: step,
        replyToCommunicationId: previous?.communicationId ?? null,
        productKnowledgeEmpty: composed.productKnowledgeEmpty,
      },
    });
    for (const technique of composed.techniques) await this.repos.sales.techniques.incrementPerformance(technique.id, "timesUsed");
    await this.store.addMessage({
      draftId: draft.id,
      campaignId: campaign.id,
      variantKey: variant.key,
      leadId: lead.id,
      step,
      followUpOf: payload.followUpOf ?? null,
      approvedAt: null,
      approvedBy: null,
      approvedHash: null,
      sentAt: null,
      error: null,
      createdAt: timestamp,
    });
    if (campaign.status === "drafting") {
      const firsts = (await this.store.listMessages(campaign.id)).filter((m) => m.step === "first").length;
      if (firsts >= campaign.audience.size) await this.store.update({ ...campaign, status: "ready", updatedAt: timestamp });
    }
    return `Wrote ${step === "first" ? "an email" : "a follow-up"} (version ${variant.key}) to ${lead.businessName}.`;
  }

  // -------------------------------------------------------------------------
  // The owner's decisions
  // -------------------------------------------------------------------------

  /**
   * Approves emails for sending. `draftIds` null approves every waiting email
   * that has no warnings; emails with warnings must be approved one at a time
   * with `acknowledged`, after the owner has read them.
   */
  async approve(campaignId: string, input: { by: string; draftIds?: string[] | null; acknowledged?: boolean }): Promise<EmailCampaignResult> {
    const campaign = await this.store.get(campaignId);
    if (!campaign) return { ok: false, campaign: null, message: "That campaign no longer exists." };
    if (campaign.status === "cancelled") return { ok: false, campaign, message: "That campaign was cancelled." };
    const messages = await this.store.listMessages(campaignId);
    const wanted = input.draftIds ? new Set(input.draftIds) : null;
    let approved = 0;
    let skippedWarnings = 0;
    const timestamp = this.now().toISOString();
    for (const message of messages) {
      if (message.approvedAt || message.sentAt) continue;
      if (wanted && !wanted.has(message.draftId)) continue;
      const draft = await this.repos.sales.drafts.get(message.draftId);
      if (!draft || draft.status !== "pending") continue;
      if (draft.warnings.length > 0 && !(wanted && input.acknowledged)) {
        skippedWarnings += 1;
        continue;
      }
      await this.store.updateMessage({ ...message, approvedAt: timestamp, approvedBy: input.by, approvedHash: shownDraftHash(draft), error: null });
      approved += 1;
    }
    let after = campaign;
    if (approved > 0 && (campaign.status === "drafting" || campaign.status === "ready")) {
      after = await this.store.update({ ...campaign, status: "sending", startedAt: campaign.startedAt ?? timestamp, updatedAt: timestamp });
    }
    if (approved > 0) await this.log("campaign_approved", `Approved ${approved} email(s) in "${campaign.name}" for sending.`, campaign);
    const parts = [approved > 0 ? `Approved ${approved} email${approved === 1 ? "" : "s"}. They go out spaced through the sending hours, up to ${campaign.settings.dailyLimit} a day.` : "Nothing new to approve."];
    if (skippedWarnings > 0) parts.push(`${skippedWarnings} with warnings were left for you to read and approve one by one.`);
    return { ok: approved > 0, campaign: after, message: parts.join(" ") };
  }

  /** Takes an approval back before the email has gone. */
  async unapprove(draftId: string): Promise<boolean> {
    const message = await this.store.getMessage(draftId);
    if (!message || message.sentAt) return false;
    await this.store.updateMessage({ ...message, approvedAt: null, approvedBy: null, approvedHash: null });
    return true;
  }

  /** Removes one email from the campaign. It is never sent. */
  async remove(draftId: string, by: string): Promise<boolean> {
    const message = await this.store.getMessage(draftId);
    if (!message || message.sentAt) return false;
    await this.store.updateMessage({ ...message, approvedAt: null, approvedBy: null, approvedHash: null });
    const result = await this.deps.approvals.reject(draftId, { by, reason: "Removed from the campaign." });
    return result.ok;
  }

  async setStatus(campaignId: string, status: "paused" | "sending" | "cancelled", by: string): Promise<EmailCampaignResult> {
    const campaign = await this.store.get(campaignId);
    if (!campaign) return { ok: false, campaign: null, message: "That campaign no longer exists." };
    if (campaign.status === "cancelled" || campaign.status === "finished") return { ok: false, campaign, message: `That campaign is ${campaign.status}.` };
    const timestamp = this.now().toISOString();
    if (status === "cancelled") {
      for (const message of await this.store.listMessages(campaignId)) {
        if (message.sentAt) continue;
        await this.store.updateMessage({ ...message, approvedAt: null, approvedBy: null, approvedHash: null });
        const draft = await this.repos.sales.drafts.get(message.draftId);
        if (draft && draft.status === "pending") await this.deps.approvals.reject(draft.id, { by, reason: "Campaign cancelled." });
      }
    }
    const after = await this.store.update({
      ...campaign,
      status,
      updatedAt: timestamp,
      finishedAt: status === "cancelled" ? timestamp : campaign.finishedAt,
    });
    await this.log(`campaign_${status}`, `${status === "paused" ? "Paused" : status === "sending" ? "Resumed" : "Cancelled"} "${campaign.name}".`, campaign);
    const message =
      status === "paused" ? "Paused. Nothing more is sent until you resume it." : status === "sending" ? "Resumed. Approved emails will go out again." : "Cancelled. Emails not yet sent will not be sent.";
    return { ok: true, campaign: after, message };
  }

  // -------------------------------------------------------------------------
  // Sending (background, every worker tick)
  // -------------------------------------------------------------------------

  /**
   * Sends at most one approved email per call, if it is sending hours, the
   * daily limit allows it, and enough time has passed since the last one.
   * Called every few minutes, that spreads a day's emails through the day.
   */
  async sendDue(): Promise<string> {
    const now = this.now();
    const queued = await this.store.listQueued(50);
    if (queued.length === 0) return "Nothing approved and waiting.";

    const mailbox = (await this.repos.sales.integrations.list()).find((a) => (a.provider === "outlook" || a.provider === "gmail") && a.status === "connected");
    const postal = ((await this.repos.settings.get(SENDER_ADDRESS_KEY)) ?? "").trim();
    const campaigns = new Map<string, OutreachCampaign | null>();
    const blocked = new Set<string>();

    for (const message of queued) {
      if (!campaigns.has(message.campaignId)) campaigns.set(message.campaignId, await this.store.get(message.campaignId));
      const campaign = campaigns.get(message.campaignId);
      if (!campaign || campaign.status !== "sending") continue;

      const reason = !mailbox
        ? "Waiting for your mailbox: connect Outlook on the Inbox page."
        : !postal
          ? "Waiting for a postal address for the email footer (Inbox, Campaigns, Settings)."
          : null;
      if (reason) {
        if (!blocked.has(campaign.id) && campaign.note !== reason) {
          await this.store.update({ ...campaign, note: reason, updatedAt: now.toISOString() });
          blocked.add(campaign.id);
        }
        continue;
      }
      if (!withinSendingWindow(now, campaign.settings)) continue;
      if ((await this.store.countSentSince(new Date(now.getTime() - ONE_DAY).toISOString())) >= campaign.settings.dailyLimit) continue;
      if ((await this.store.countSentSince(new Date(now.getTime() - sendingGapMs(campaign.settings)).toISOString())) > 0) return "Spacing emails out; next one later.";

      return this.sendOne(message, campaign, mailbox!.id);
    }
    return "Nothing can be sent right now (outside sending hours, daily limit reached, paused, or waiting on setup).";
  }

  private async sendOne(message: CampaignMessage, campaign: OutreachCampaign, mailboxAccountId: string): Promise<string> {
    const timestamp = this.now().toISOString();
    const draft = await this.repos.sales.drafts.get(message.draftId);
    if (!draft || draft.status === "rejected" || draft.status === "superseded") {
      await this.store.updateMessage({ ...message, approvedAt: null, error: "Removed before sending." });
      return "Removed before sending.";
    }
    if (message.step === "follow_up" && (await this.hasReplied(message.leadId, draft.recipient))) {
      // They answered after the follow-up was written: a nudge now would be rude, so it is dropped.
      await this.store.updateMessage({ ...message, approvedAt: null, approvedBy: null, approvedHash: null, error: "They replied, so the follow-up was not sent." });
      await this.deps.approvals.reject(draft.id, { by: "system", reason: "They replied before the follow-up went." });
      return "They replied; follow-up dropped.";
    }
    if (!hasFooter(draft.body)) {
      // Never send first-contact email without the address and the way to opt out.
      await this.store.updateMessage({ ...message, approvedAt: null, approvedBy: null, approvedHash: null, error: "The footer (address and opt-out line) is missing. Open the email, save it again, then approve it." });
      return "Footer missing; waiting for a new approval.";
    }
    if (draft.body.includes(ADDRESS_PLACEHOLDER)) {
      // Written before the postal address was set; never send the placeholder.
      await this.store.updateMessage({ ...message, approvedAt: null, approvedBy: null, approvedHash: null });
      return "Footer still has no postal address; waiting for a new approval.";
    }
    if (!message.approvedHash || shownDraftHash(draft) !== message.approvedHash) {
      // Edited after approval: those words were not approved.
      await this.store.updateMessage({ ...message, approvedAt: null, approvedBy: null, approvedHash: null });
      return "Changed after approval; waiting for a new approval.";
    }
    await this.repos.sales.drafts.update({ ...draft, mailboxAccountId, updatedAt: timestamp });
    const result = await this.deps.approvals.approveAndSend(draft.id, {
      by: message.approvedBy ?? "owner",
      acknowledged: true,
      shownHash: message.approvedHash,
    });
    if (!result.ok) {
      await this.store.updateMessage({ ...message, error: result.message.slice(0, 500) });
      await this.log("campaign_send_failed", `Could not send to ${draft.businessName ?? draft.recipient}: ${result.message}`, campaign, "warn");
      return `Not sent: ${result.message}`;
    }
    await this.store.updateMessage({ ...message, sentAt: this.now().toISOString(), error: null });
    if (campaign.note?.startsWith("Waiting")) await this.store.update({ ...campaign, note: null, updatedAt: timestamp });
    await this.crmLogSent(draft);
    return `Sent version ${message.variantKey} to ${draft.businessName ?? draft.recipient}.`;
  }

  /**
   * Saves the owner's changes to one campaign email. Any footer they left in,
   * changed or deleted is replaced by the standard one, so the address and
   * the way to opt out are always there. An approved email goes back to
   * waiting: the new words have not been approved.
   */
  async saveEdit(draftId: string, input: { by: string; body: string; subject?: string | null }): Promise<{ ok: boolean; message: string }> {
    const message = await this.store.getMessage(draftId);
    if (!message) return { ok: false, message: "That email is not part of a campaign." };
    if (message.sentAt) return { ok: false, message: "That email has already gone." };
    const words = stripFooter(input.body.replace(/\r\n/g, "\n")).trim();
    if (!words) return { ok: false, message: "The email is empty." };
    const postal = ((await this.repos.settings.get(SENDER_ADDRESS_KEY)) ?? "").trim();
    await this.unapprove(draftId);
    const saved = await this.deps.approvals.saveEdits(draftId, { by: input.by, body: `${words}${campaignFooter(postal || ADDRESS_PLACEHOLDER)}`, subject: input.subject });
    return saved.ok ? { ok: true, message: "Saved. Approve it when you're happy." } : { ok: false, message: saved.message };
  }

  /**
   * Puts a newly saved postal address into the footer of every unsent campaign
   * email that was written without one. Only our footer changes; an email that
   * was approved goes back to waiting, because its words changed.
   */
  async fillSenderAddress(address: string): Promise<number> {
    const postal = address.trim();
    if (!postal) return 0;
    let filled = 0;
    for (const campaign of await this.store.list({ status: ["drafting", "ready", "sending", "paused"], limit: 200 })) {
      for (const message of await this.store.listMessages(campaign.id)) {
        if (message.sentAt) continue;
        const draft = await this.repos.sales.drafts.get(message.draftId);
        if (!draft || draft.status !== "pending" || !draft.body.includes(ADDRESS_PLACEHOLDER)) continue;
        const body = draft.body.split(ADDRESS_PLACEHOLDER).join(postal);
        const saved = await this.deps.approvals.saveEdits(draft.id, { by: "system", body, subject: draft.subject });
        if (!saved.ok || !saved.draft) continue;
        await this.repos.sales.drafts.update({
          ...saved.draft,
          originalBody: saved.draft.originalBody.split(ADDRESS_PLACEHOLDER).join(postal),
          warnings: saved.draft.warnings.filter((w) => !w.startsWith(ADDRESS_WARNING_PREFIX)),
        });
        if (message.approvedAt) await this.store.updateMessage({ ...message, approvedAt: null, approvedBy: null, approvedHash: null });
        filled += 1;
      }
    }
    return filled;
  }

  // -------------------------------------------------------------------------
  // Follow-ups (background, daily-ish)
  // -------------------------------------------------------------------------

  private async hasReplied(leadId: string, address: string): Promise<boolean> {
    const outcomes = await this.repos.sales.outcomes.list({ leadId, limit: 50 });
    if (outcomes.some((o) => o.kind === "reply_received" || o.kind === "opted_out")) return true;
    const inbound = await this.repos.communications.list({ channel: "email", destination: address, limit: 10 });
    return inbound.some((c) => c.direction === "inbound");
  }

  /** Queues a follow-up draft for every first email that has gone unanswered long enough. */
  async queueFollowUps(): Promise<string> {
    const campaigns = await this.store.list({ status: ["sending", "ready"], limit: 100 });
    let queued = 0;
    for (const campaign of campaigns) {
      const days = campaign.settings.followUpDays;
      if (!days) continue;
      const before = new Date(this.now().getTime() - days * ONE_DAY).toISOString();
      const due = (await this.store.listAwaitingFollowUp(before, 200)).filter((m) => m.campaignId === campaign.id);
      for (const message of due) {
        const draft = await this.repos.sales.drafts.get(message.draftId);
        if (!draft || (await this.hasReplied(message.leadId, draft.recipient))) continue;
        const { created } = await this.deps.queue.enqueue(
          "draft_campaign_email",
          { campaignId: campaign.id, leadId: message.leadId, variantKey: message.variantKey, followUpOf: message.draftId },
          { dedupeKey: `campaign:${campaign.id}:${message.leadId}:follow_up`, priority: 6 }
        );
        if (created) queued += 1;
      }
    }
    return queued ? `Writing ${queued} follow-up(s).` : "No follow-ups due.";
  }

  // -------------------------------------------------------------------------
  // CRM
  // -------------------------------------------------------------------------

  private async crmLogSent(draft: SalesDraft): Promise<void> {
    if (!this.deps.crm || !draft.leadId) return;
    try {
      const records = await this.deps.crm.getRecords(draft.leadId);
      if (!records.some((r) => r.externalDealId)) return; // only leads already in the CRM; a cold email alone does not make a deal
      await this.deps.crm.logCall(draft.leadId, { subject: `Email sent: ${draft.subject ?? ""}`.slice(0, 200), note: stripFooter(draft.body), type: "email" });
    } catch (error) {
      await this.log("crm_log_failed", `Could not log the email to the CRM: ${errorMessage(error)}`, null, "warn");
    }
  }

  /**
   * Keeps the CRM in step with campaign replies:
   *   - a positive reply puts the lead in the CRM (a deal) and logs the reply;
   *   - a deal marked won in the CRM is recorded as "became a customer" and
   *     credited to the campaign version that started the conversation.
   */
  async syncCrm(): Promise<string> {
    if (!this.deps.crm) return "No CRM connected.";
    const since = new Date(this.now().getTime() - 60 * ONE_DAY).toISOString();
    const outcomes = await this.repos.sales.outcomes.list({ since, limit: 5000 });
    let pushed = 0;
    let won = 0;
    const leadIds = new Set<string>();
    for (const o of outcomes) if (o.leadId && (o.kind === "positive_reply" || o.kind === "meeting_booked" || o.kind === "demo_booked")) leadIds.add(o.leadId);

    for (const leadId of leadIds) {
      const messages = await this.store.messagesForLead(leadId);
      if (messages.length === 0) continue;
      try {
        const records = await this.deps.crm.getRecords(leadId);
        if (!records.some((r) => r.externalDealId)) {
          const lead = await this.repos.leads.getById(leadId);
          if (!lead) continue;
          await this.deps.crm.pushLead(lead);
          const reply = outcomes.find((o) => o.leadId === leadId && o.kind === "positive_reply" && o.communicationId);
          const inbound = reply?.communicationId ? await this.repos.communications.getById(reply.communicationId) : null;
          await this.deps.crm.logCall(leadId, {
            subject: `Positive reply to campaign email (version ${messages[messages.length - 1].variantKey})`,
            note: inbound?.body?.slice(0, 4000) ?? null,
            type: "email",
          });
          pushed += 1;
        }
      } catch (error) {
        await this.log("crm_sync_failed", `CRM update failed for a lead: ${errorMessage(error)}`, null, "warn");
      }
    }

    // Won deals, for every lead a campaign reached that is in the CRM.
    const campaigns = await this.store.list({ limit: 100 });
    const timestamp = this.now().toISOString();
    for (const campaign of campaigns) {
      for (const message of await this.store.listMessages(campaign.id)) {
        if (message.step !== "first" || !message.sentAt) continue;
        try {
          const records = await this.deps.crm.getRecords(message.leadId);
          const dealId = records.find((r) => r.externalDealId)?.externalDealId;
          if (!dealId) continue;
          const already = await this.repos.sales.outcomes.list({ leadId: message.leadId, kind: "converted", limit: 1 });
          if (already.length > 0) continue;
          if ((await this.deps.crm.dealStatus(dealId)) !== "won") continue;
          const lead = await this.repos.sales.leads.get(message.leadId);
          await this.repos.sales.outcomes.record({
            id: randomUUID(),
            kind: "converted",
            leadId: message.leadId,
            threadKey: null,
            draftId: message.draftId,
            communicationId: null,
            channel: "email",
            industry: lead?.industry ?? null,
            techniqueIds: [],
            recordedBy: "system",
            notes: "Deal marked won in Pipedrive.",
            occurredAt: timestamp,
            createdAt: timestamp,
          });
          won += 1;
        } catch (error) {
          await this.log("crm_sync_failed", `Could not read a deal from the CRM: ${errorMessage(error)}`, null, "warn");
        }
      }
    }
    return `CRM: ${pushed} lead(s) added after positive replies, ${won} won deal(s) recorded.`;
  }

  // -------------------------------------------------------------------------
  // Results
  // -------------------------------------------------------------------------

  async progress(campaignId: string): Promise<EmailCampaignProgress> {
    const campaign = await this.store.get(campaignId);
    const messages = (await this.store.listMessages(campaignId)).filter((m) => m.step === "first");
    const progress: EmailCampaignProgress = { planned: campaign?.audience.size ?? messages.length, written: messages.length, waiting: 0, approved: 0, sent: 0, failed: 0, removed: 0 };
    for (const m of messages) {
      if (m.sentAt) progress.sent += 1;
      else if (m.error && m.error !== "Removed before sending.") progress.failed += 1;
      else if (m.approvedAt) progress.approved += 1;
      else {
        const draft = await this.repos.sales.drafts.get(m.draftId);
        if (draft?.status === "pending") progress.waiting += 1;
        else progress.removed += 1;
      }
    }
    return progress;
  }

  async results(campaignId: string): Promise<EmailCampaignResults | null> {
    const campaign = await this.store.get(campaignId);
    if (!campaign) return null;
    const messages = await this.store.listMessages(campaignId);
    const firsts = messages.filter((m) => m.step === "first");
    const byLead = new Map(firsts.map((m) => [m.leadId, m]));
    const since = campaign.createdAt;
    const outcomes = (await this.repos.sales.outcomes.list({ since, limit: 10_000 })).filter((o) => o.leadId && byLead.has(o.leadId));

    const leadsWith = (variantKey: string, kinds: SalesOutcome["kind"][]) =>
      new Set(outcomes.filter((o) => kinds.includes(o.kind) && byLead.get(o.leadId!)?.variantKey === variantKey).map((o) => o.leadId)).size;

    const variants: VariantResult[] = [];
    for (const v of campaign.variants) {
      const mine = firsts.filter((m) => m.variantKey === v.key);
      let waiting = 0;
      for (const m of mine) {
        if (m.approvedAt || m.sentAt) continue;
        const d = await this.repos.sales.drafts.get(m.draftId);
        if (d?.status === "pending") waiting += 1;
      }
      const sent = mine.filter((m) => m.sentAt).length;
      const replied = leadsWith(v.key, ["reply_received"]);
      const positive = leadsWith(v.key, ["positive_reply", "meeting_booked", "demo_booked", "converted"]);
      variants.push({
        key: v.key,
        name: v.name,
        approach: v.approach,
        written: mine.length,
        waiting,
        approved: mine.filter((m) => m.approvedAt && !m.sentAt).length,
        sent,
        replied,
        positive,
        negative: leadsWith(v.key, ["negative_reply", "not_interested"]),
        optedOut: leadsWith(v.key, ["opted_out"]),
        meetings: leadsWith(v.key, ["meeting_booked"]),
        demos: leadsWith(v.key, ["demo_booked"]),
        won: leadsWith(v.key, ["converted"]),
        replyRate: sent ? replied / sent : null,
        positiveRate: sent ? positive / sent : null,
        enoughData: sent >= MIN_SENT_PER_VERSION,
      });
    }

    const sum = (k: keyof VariantResult) => variants.reduce((n, v) => n + (typeof v[k] === "number" ? (v[k] as number) : 0), 0);
    const totalSent = sum("sent");
    const totals = {
      written: sum("written"),
      waiting: sum("waiting"),
      approved: sum("approved"),
      sent: totalSent,
      replied: sum("replied"),
      positive: sum("positive"),
      negative: sum("negative"),
      optedOut: sum("optedOut"),
      meetings: sum("meetings"),
      demos: sum("demos"),
      won: sum("won"),
      replyRate: totalSent ? sum("replied") / totalSent : null,
      positiveRate: totalSent ? sum("positive") / totalSent : null,
    };

    const { verdict, leaderKey, confident } = judge(variants);
    return { campaign, variants, totals, verdict, leaderKey, confident };
  }

  // -------------------------------------------------------------------------
  // Reports and the next round
  // -------------------------------------------------------------------------

  /**
   * Writes a short report and proposes the next round: keep the leader, try
   * one new idea against it. Stored as a proposal; nothing changes until the
   * owner accepts it.
   */
  async writeReport(campaignId: string): Promise<EmailCampaignResult> {
    const results = await this.results(campaignId);
    if (!results) return { ok: false, campaign: null, message: "That campaign no longer exists." };
    const { campaign } = results;
    if (results.totals.sent === 0) return { ok: false, campaign, message: "Nothing has been sent yet, so there is nothing to report." };
    if (!this.deps.gateway.llm) return { ok: false, campaign, message: "No AI model is connected, so the report cannot be written." };

    const table = results.variants
      .map(
        (v) =>
          `Version ${v.key} "${v.name}" — approach: ${v.approach}\nSent ${v.sent}; replied ${v.replied}; positive ${v.positive}; not interested ${v.negative}; opted out ${v.optedOut}; meetings ${v.meetings}; demos ${v.demos}; won ${v.won}.`
      )
      .join("\n\n");
    // A few real replies per version, so the suggestion is grounded in what people said.
    const samples: string[] = [];
    for (const v of results.variants) {
      const messages = (await this.store.listMessages(campaignId)).filter((m) => m.variantKey === v.key && m.step === "first" && m.sentAt).slice(0, 40);
      for (const m of messages) {
        if (samples.length >= 12) break;
        const draft = await this.repos.sales.drafts.get(m.draftId);
        if (!draft) continue;
        const replies = (await this.repos.communications.list({ channel: "email", destination: draft.recipient, limit: 5 })).filter((c) => c.direction === "inbound");
        if (replies[0]) samples.push(`Version ${v.key} reply: ${replies[0].body.slice(0, 600)}`);
      }
    }
    const system = `You analyse the results of a cold email test for a small-business software company and suggest the next round. Be honest about small numbers: with fewer than ${MIN_SENT_PER_VERSION} emails sent per version, or a handful of replies, differences are usually luck, and you must say so. Never invent numbers. Suggest exactly one new approach to test against the best current version (or, if nothing is clear, against the two best). Approaches must be honest and must not promise discounts, trials or results.

${UNTRUSTED_CONTENT_RULE}`;
    const text = [
      `Campaign "${campaign.name}", round ${campaign.round}.`,
      `Our statistical read: ${results.verdict}`,
      table,
      samples.length ? `<replies>\n${samples.join("\n---\n")}\n</replies>` : "(No replies yet.)",
    ].join("\n\n");
    const { data, model } = await this.deps.gateway.generateJson<{ summary: string; keep_key: string; new_name: string; new_approach: string; why: string }>(
      {
        purpose: "campaign_report",
        system,
        content: [{ type: "text", text }],
        schema: {
          type: "object",
          additionalProperties: false,
          required: ["summary", "keep_key", "new_name", "new_approach", "why"],
          properties: {
            summary: { type: "string", description: "3-5 short sentences for the owner: what happened, what it means, how sure we are." },
            keep_key: { type: "string", description: "The version to keep for the next round." },
            new_name: { type: "string" },
            new_approach: { type: "string" },
            why: { type: "string", description: "One or two sentences on why this new approach is worth testing." },
          },
        },
        effort: "medium",
        maxTokens: 3000,
      },
      campaign.id
    );
    const timestamp = this.now().toISOString();
    const after = await this.store.update({
      ...campaign,
      report: { writtenAt: timestamp, summary: data.summary, verdict: results.verdict, model },
      updatedAt: timestamp,
    });
    const keep = campaign.variants.find((v) => v.key === data.keep_key) ?? campaign.variants.find((v) => v.key === results.leaderKey) ?? campaign.variants[0];
    const nextVariants = [
      { name: keep.name, approach: keep.approach },
      { name: data.new_name.slice(0, 80), approach: data.new_approach.slice(0, 1500) },
    ];
    // Earlier open suggestions for this campaign are replaced by this one.
    for (const old of await this.repos.sales.proposals.list({ status: "open", limit: 200 })) {
      if (old.kind === "campaign_round" && old.targetId === campaign.id) {
        await this.repos.sales.proposals.update({ ...old, status: "dismissed", decidedAt: timestamp, decidedBy: "system" });
      }
    }
    await this.repos.sales.proposals.create({
      id: randomUUID(),
      kind: "campaign_round",
      targetId: campaign.id,
      title: `Next round of "${campaign.name}": keep "${keep.name}", test "${nextVariants[1].name}"`,
      payload: { variants: nextVariants, audience: { ...campaign.audience }, settings: campaign.settings },
      rationale: data.why,
      evidence: results.variants.map((v) => `${v.key} ${v.name}: ${v.sent} sent, ${v.positive} positive`),
      status: "open",
      createdAt: timestamp,
      decidedAt: null,
      decidedBy: null,
    });
    await this.log("campaign_report", `Wrote a report on "${campaign.name}" and suggested the next round.`, campaign);
    return { ok: true, campaign: after, message: "Report written, with a suggested next round for you to accept or dismiss." };
  }

  /** The owner accepts a suggested next round: a new campaign to new leads, with the suggested versions. */
  async acceptRound(proposalId: string, input: { by: string; size?: number }): Promise<EmailCampaignResult> {
    const proposal = await this.repos.sales.proposals.get(proposalId);
    if (!proposal || proposal.kind !== "campaign_round") return { ok: false, campaign: null, message: "That suggestion no longer exists." };
    if (proposal.status !== "open") return { ok: false, campaign: null, message: "That suggestion was already decided." };
    const previous = proposal.targetId ? await this.store.get(proposal.targetId) : null;
    const payload = proposal.payload as { variants?: Array<{ name: string; approach: string }>; audience?: CampaignAudience; settings?: CampaignSettings };
    const audience = payload.audience ?? previous?.audience ?? { city: null, industry: null, minScore: null, size: 50 };
    const created = await this.create({
      name: previous ? `${previous.name.replace(/ \(round \d+\)$/, "")} (round ${previous.round + 1})` : null,
      audience: { ...audience, size: input.size ?? audience.size },
      variants: payload.variants ?? null,
      settings: payload.settings ?? previous?.settings ?? null,
      createdBy: input.by,
      previousCampaignId: previous?.id ?? null,
      round: (previous?.round ?? 0) + 1,
    });
    if (created.ok) {
      const timestamp = this.now().toISOString();
      await this.repos.sales.proposals.update({ ...proposal, status: "accepted", decidedAt: timestamp, decidedBy: input.by });
    }
    return created;
  }

  async dismissRound(proposalId: string, by: string): Promise<boolean> {
    const proposal = await this.repos.sales.proposals.get(proposalId);
    if (!proposal || proposal.kind !== "campaign_round" || proposal.status !== "open") return false;
    await this.repos.sales.proposals.update({ ...proposal, status: "dismissed", decidedAt: this.now().toISOString(), decidedBy: by });
    return true;
  }
}

/** The footer is added by us; the writer and the report see the email without it. */
export function stripFooter(body: string): string {
  const at = body.lastIndexOf("\n\n--\n");
  return at >= 0 ? body.slice(0, at).trimEnd() : body;
}

/**
 * The honest read on which version is ahead. Judged on positive replies
 * (interest, meetings, demos, sales); only called clear when every version has
 * enough sends and the gap is unlikely to be luck (one-sided z ≥ 1.65).
 */
export function judge(variants: VariantResult[]): { verdict: string; leaderKey: string | null; confident: boolean } {
  const sentAny = variants.filter((v) => v.sent > 0);
  if (sentAny.length === 0) return { verdict: "Nothing sent yet.", leaderKey: null, confident: false };
  if (variants.length === 1) {
    const v = variants[0];
    return {
      verdict: `${v.sent} sent, ${v.replied} replied, ${v.positive} positive. There is only one version, so there is nothing to compare.`,
      leaderKey: v.key,
      confident: false,
    };
  }
  const ranked = [...variants].sort((a, b) => (b.positiveRate ?? 0) - (a.positiveRate ?? 0) || (b.replyRate ?? 0) - (a.replyRate ?? 0));
  const [leader, runnerUp] = ranked;
  const short = variants.filter((v) => !v.enoughData);
  if (short.length > 0) {
    const need = short.map((v) => `${v.key} needs ${MIN_SENT_PER_VERSION - v.sent} more`).join(", ");
    const ahead = (leader.positive ?? 0) > (runnerUp.positive ?? 0) ? ` ${leader.key} ("${leader.name}") is ahead so far.` : "";
    return { verdict: `Not enough data yet (${need} sent before the numbers mean much).${ahead}`, leaderKey: leader.positive > 0 ? leader.key : null, confident: false };
  }
  if (leader.positive === 0) return { verdict: "No positive replies yet in any version.", leaderKey: null, confident: false };
  const z = zScore(leader.positive, leader.sent, runnerUp.positive, runnerUp.sent);
  if (z >= 1.65 && leader.positive >= 3) {
    return { verdict: `${leader.key} ("${leader.name}") is clearly ahead on positive replies (${leader.positive} of ${leader.sent}, against ${runnerUp.positive} of ${runnerUp.sent}).`, leaderKey: leader.key, confident: true };
  }
  return {
    verdict: `${leader.key} ("${leader.name}") is ahead on positive replies (${leader.positive} of ${leader.sent}, against ${runnerUp.positive} of ${runnerUp.sent}), but not by enough to be sure it isn't luck.`,
    leaderKey: leader.key,
    confident: false,
  };
}

/** Kept for the CRM adapter wiring: a lead snapshot is not enough for a push. */
export type { LeadSnapshot };
