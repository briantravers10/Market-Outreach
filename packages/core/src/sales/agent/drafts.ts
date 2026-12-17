import { randomUUID } from "node:crypto";
import type { CommsService } from "../../comms/commsService";
import type { Communication } from "../../comms/types";
import type { Repositories } from "../../types";
import type { DraftContext, LeadSnapshot, SalesDraft } from "../types";
import { logSalesActivity, normalizeAddress } from "../util";
import type { AgentInput, Analysis, ComposedReply, ConversationTurn, ResponseAgent } from "./responseAgent";
import { detectOptOut } from "./safety";

/**
 * Drafts: everything between a customer's message and the owner's decision.
 *
 *   inbound message ─► opt-out? ──yes──► recorded, no reply drafted
 *                       │no
 *                       ▼
 *                 analyse ─► should not reply? ─► noted, no draft
 *                       ▼
 *                 compose (techniques + product facts) ─► grounding check
 *                       ▼
 *                 Communications Centre row, awaiting approval
 *
 * Nothing here sends. Sending is a separate, explicit owner action that
 * re-checks the opt-out list and the approval fingerprint (see approval.ts).
 */

export type DraftOutcome =
  | { kind: "draft"; draft: SalesDraft }
  | { kind: "opted_out"; message: string }
  | { kind: "no_reply"; message: string; analysis?: Analysis }
  | { kind: "blocked"; message: string };

export interface DraftServiceDeps {
  repos: Repositories;
  agent: ResponseAgent | null;
  comms: CommsService;
  now?: () => Date;
}

function replySubject(subject: string | null): string | null {
  if (!subject) return null;
  return /^re:/i.test(subject.trim()) ? subject.trim() : `Re: ${subject.trim()}`;
}

export class DraftService {
  private readonly now: () => Date;

  constructor(private readonly deps: DraftServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  private get sales() {
    return this.deps.repos.sales;
  }

  /** Every address we hold for a contact is checked: an opt-out by email stops texts too. */
  async isOptedOut(channel: "email" | "sms", address: string, lead: LeadSnapshot | null = null): Promise<boolean> {
    const checks: Array<["email" | "sms", string]> = [[channel, address]];
    if (lead?.email) checks.push(["email", lead.email]);
    if (lead?.phone) checks.push(["sms", lead.phone]);
    for (const [c, a] of checks) {
      const normalized = normalizeAddress(c, a);
      if (normalized && (await this.sales.optOuts.find(c, normalized))) return true;
    }
    return false;
  }

  async recordOptOut(input: {
    channel: "email" | "sms";
    address: string;
    lead: LeadSnapshot | null;
    reason: string;
    sourceCommunicationId: string | null;
    createdBy: string;
  }): Promise<void> {
    const timestamp = this.now().toISOString();
    const targets: Array<["email" | "sms", string]> = [[input.channel, input.address]];
    // "Do not contact me" covers every channel we have for them.
    if (input.lead?.email) targets.push(["email", input.lead.email]);
    if (input.lead?.phone) targets.push(["sms", input.lead.phone]);
    for (const [channel, raw] of targets) {
      const address = normalizeAddress(channel, raw);
      if (!address || (await this.sales.optOuts.find(channel, address))) continue;
      await this.sales.optOuts.add({
        id: randomUUID(),
        channel,
        address,
        leadId: input.lead?.id ?? null,
        reason: input.reason.slice(0, 500),
        sourceCommunicationId: input.sourceCommunicationId,
        createdBy: input.createdBy,
        createdAt: timestamp,
      });
    }
    await this.sales.outcomes.record({
      id: randomUUID(),
      kind: "opted_out",
      leadId: input.lead?.id ?? null,
      threadKey: null,
      draftId: null,
      communicationId: input.sourceCommunicationId,
      channel: input.channel,
      industry: input.lead?.industry ?? null,
      techniqueIds: [],
      recordedBy: input.createdBy === "owner" ? "owner" : "system",
      notes: input.reason.slice(0, 500),
      occurredAt: timestamp,
      createdAt: timestamp,
    });
    // Anything already waiting to go to them is cancelled, not just future drafts.
    for (const draft of await this.sales.drafts.list({ status: ["pending", "saved", "approved"], limit: 500 })) {
      const match = targets.some(([c, a]) => draft.channel === c && normalizeAddress(c, draft.recipient) === normalizeAddress(c, a));
      if (!match) continue;
      await this.sales.drafts.update({ ...draft, status: "rejected", warnings: [...draft.warnings, "Cancelled: the contact opted out."], updatedAt: timestamp, decidedAt: timestamp });
      if (draft.communicationId) await this.deps.comms.cancel(draft.communicationId).catch(() => null);
    }
    await logSalesActivity(this.sales.activity, input.createdBy === "owner" ? "owner" : "response_agent", "opted_out", `${input.address} asked not to be contacted (${input.reason.slice(0, 120)}). Recorded on every channel we hold for them.`, {
      level: "warn",
      now: this.now,
    });
  }

  /** Matches an address to a lead. More than one match is reported as ambiguous rather than guessed. */
  async matchLead(channel: "email" | "sms", address: string, leadId: string | null): Promise<{ lead: LeadSnapshot | null; ambiguous: number }> {
    if (leadId) return { lead: await this.sales.leads.get(leadId), ambiguous: 0 };
    const normalized = normalizeAddress(channel, address);
    if (!normalized) return { lead: null, ambiguous: 0 };
    const matches = channel === "email" ? await this.sales.leads.findByEmail(normalized) : await this.sales.leads.findByPhoneDigits(normalized.replace(/\D/g, "").slice(-10));
    if (matches.length === 1) return { lead: matches[0], ambiguous: 0 };
    return { lead: null, ambiguous: matches.length };
  }

  /** The conversation with this address: messages actually received and sent, oldest first. */
  async history(channel: "email" | "sms", address: string, excludeId: string | null): Promise<ConversationTurn[]> {
    const rows = await this.deps.repos.communications.list({ channel, destination: address, limit: 40 });
    return rows
      .filter((c) => c.id !== excludeId && (c.status === "received" || c.status === "sent"))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((c) => ({ direction: c.direction, subject: c.subject, body: c.body, at: c.sentAt ?? c.createdAt }));
  }

  /** Drafts a reply to a message received through the Communications Centre. */
  async draftReplyToInbound(inboundId: string): Promise<DraftOutcome> {
    const inbound = await this.deps.repos.communications.getById(inboundId);
    if (!inbound || inbound.direction !== "inbound") return { kind: "blocked", message: "That message no longer exists." };
    const { lead, ambiguous } = await this.matchLead(inbound.channel, inbound.destination, inbound.leadId);

    const rule = detectOptOut(inbound.body, inbound.channel);
    if (rule.optOut) {
      await this.recordOptOut({ channel: inbound.channel, address: inbound.destination, lead, reason: `Said: “${rule.evidence}”`, sourceCommunicationId: inbound.id, createdBy: "response_agent" });
      return { kind: "opted_out", message: `${inbound.destination} opted out. No reply was drafted.` };
    }
    if (await this.isOptedOut(inbound.channel, inbound.destination, lead)) {
      return { kind: "opted_out", message: `${inbound.destination} has opted out. No reply was drafted.` };
    }
    if (!this.deps.agent) return { kind: "blocked", message: "No AI model is connected." };

    const meta = await this.sales.messageMeta.get(inbound.id);
    const input: AgentInput = {
      channel: inbound.channel,
      from: inbound.destination,
      subject: inbound.subject,
      body: inbound.body,
      history: await this.history(inbound.channel, inbound.destination, inbound.id),
      lead,
      contactName: inbound.contactName,
      businessName: inbound.businessName ?? lead?.businessName ?? null,
    };
    const analysis = await this.deps.agent.analyze(input, inbound.id);
    if (analysis.optOutRequested) {
      await this.recordOptOut({ channel: inbound.channel, address: inbound.destination, lead, reason: `Said: “${analysis.optOutQuote || "asked not to be contacted"}”`, sourceCommunicationId: inbound.id, createdBy: "response_agent" });
      return { kind: "opted_out", message: `${inbound.destination} asked not to be contacted. Recorded; no reply drafted.` };
    }
    await this.recordReplyOutcome(inbound, lead, analysis);
    if (!analysis.shouldReply) {
      await logSalesActivity(this.sales.activity, "response_agent", "no_reply_needed", `No reply drafted to ${inbound.destination}: ${analysis.reasonNoReply}`, { subjectType: "communication", subjectId: inbound.id, now: this.now });
      return { kind: "no_reply", message: analysis.reasonNoReply || "No reply needed.", analysis };
    }

    const composed = await this.deps.agent.compose(input, analysis, {}, inbound.id);
    const warnings = ambiguous > 1 ? [`${ambiguous} leads share this address, so none was assumed. Check who this is.`, ...composed.warnings] : composed.warnings;
    const draft = await this.save({
      inbound,
      threadKey: meta?.threadKey ?? `addr:${normalizeAddress(inbound.channel, inbound.destination)}`,
      mailboxAccountId: meta?.mailboxAccountId ?? null,
      lead,
      input,
      analysis,
      composed: { ...composed, warnings },
      practice: false,
      revisionOf: null,
      revisionInstruction: null,
    });
    return { kind: "draft", draft };
  }

  /** A practice run from the AI Sales Agent page. Saved, never sendable. */
  async practice(input: AgentInput): Promise<DraftOutcome> {
    const rule = detectOptOut(input.body, input.channel);
    if (rule.optOut) return { kind: "opted_out", message: `That message is an opt-out (“${rule.evidence}”). For a real contact it would be recorded and no reply drafted.` };
    if (!this.deps.agent) return { kind: "blocked", message: "No AI model is connected." };
    const analysis = await this.deps.agent.analyze(input);
    if (analysis.optOutRequested) return { kind: "opted_out", message: `The agent read this as an opt-out (“${analysis.optOutQuote}”). For a real contact it would be recorded and no reply drafted.` };
    if (!analysis.shouldReply) return { kind: "no_reply", message: analysis.reasonNoReply || "The agent would not reply to this.", analysis };
    const composed = await this.deps.agent.compose(input, analysis);
    const draft = await this.save({ inbound: null, threadKey: `practice:${randomUUID()}`, mailboxAccountId: null, lead: input.lead, input, analysis, composed, practice: true, revisionOf: null, revisionInstruction: null });
    return { kind: "draft", draft };
  }

  /** "Make it shorter", "mention the free migration", "less formal": a new version, the old one superseded. */
  async revise(draftId: string, instruction: string, by: string): Promise<DraftOutcome> {
    return this.redo(draftId, { instruction: instruction.trim(), by });
  }

  /** A fresh attempt with a different approach. */
  async regenerate(draftId: string, by: string): Promise<DraftOutcome> {
    return this.redo(draftId, { instruction: null, by });
  }

  private async redo(draftId: string, options: { instruction: string | null; by: string }): Promise<DraftOutcome> {
    const previous = await this.sales.drafts.get(draftId);
    if (!previous) return { kind: "blocked", message: "That draft no longer exists." };
    if (previous.status === "sent") return { kind: "blocked", message: "That draft was already sent." };
    if (options.instruction !== null && options.instruction.length < 2) return { kind: "blocked", message: "Say how it should change." };
    if (!this.deps.agent) return { kind: "blocked", message: "No AI model is connected." };
    const inbound = previous.inboundCommunicationId ? await this.deps.repos.communications.getById(previous.inboundCommunicationId) : null;
    const lead = previous.leadId ? await this.sales.leads.get(previous.leadId) : null;
    if (!previous.context.practice && (await this.isOptedOut(previous.channel, previous.recipient, lead))) {
      return { kind: "opted_out", message: "This contact has opted out; no new version was written." };
    }
    const input: AgentInput = {
      channel: previous.channel,
      from: previous.recipient,
      subject: inbound?.subject ?? previous.context.inboundSubject ?? null,
      body: inbound?.body ?? previous.context.inboundBody ?? "",
      history: inbound ? await this.history(inbound.channel, inbound.destination, inbound.id) : [],
      lead,
      contactName: previous.recipientName,
      businessName: previous.businessName,
    };
    const analysis: Analysis = {
      intent: (previous.intent as Analysis["intent"]) ?? "other",
      sentiment: (previous.sentiment as Analysis["sentiment"]) ?? "neutral",
      interestLevel: (previous.context.interestLevel as Analysis["interestLevel"]) ?? "low",
      objections: previous.objections.map((o) => {
        const [type, ...quote] = o.split(": ");
        return { type: type as Analysis["objections"][number]["type"], quote: quote.join(": ") };
      }),
      buyingSignals: previous.buyingSignals,
      questions: previous.context.questions ?? [],
      optOutRequested: false,
      optOutQuote: "",
      shouldReply: true,
      reasonNoReply: "",
      searchQuery: previous.context.searchQuery ?? input.body.slice(0, 300),
      categories: [],
      injectionAttemptNoted: false,
    };
    const composed = await this.deps.agent.compose(
      input,
      analysis,
      options.instruction ? { revision: { previous: previous.body, instruction: options.instruction } } : { avoid: previous.body },
      previous.id
    );
    const timestamp = this.now().toISOString();
    await this.sales.drafts.update({ ...previous, status: "superseded", updatedAt: timestamp, decidedAt: timestamp });
    if (previous.communicationId) await this.deps.comms.cancel(previous.communicationId).catch(() => null);
    const draft = await this.save({
      inbound,
      threadKey: previous.threadKey ?? `addr:${previous.recipient}`,
      mailboxAccountId: previous.mailboxAccountId,
      lead,
      input,
      analysis,
      composed,
      practice: Boolean(previous.context.practice),
      revisionOf: previous.id,
      revisionInstruction: options.instruction,
      subjectOverride: previous.subject,
    });
    await logSalesActivity(this.sales.activity, "owner", options.instruction ? "draft_revised" : "draft_regenerated", options.instruction ? `Asked for a revision: “${options.instruction.slice(0, 160)}”.` : "Asked for a different version.", {
      subjectType: "draft",
      subjectId: draft.id,
      now: this.now,
    });
    return { kind: "draft", draft };
  }

  private async recordReplyOutcome(inbound: Communication, lead: LeadSnapshot | null, analysis: Analysis): Promise<void> {
    // Drafting the same message twice must not count the reply twice.
    const already = await this.sales.outcomes.list({ since: inbound.createdAt, limit: 500 });
    if (already.some((o) => o.communicationId === inbound.id && o.kind === "reply_received")) return;
    // The techniques credited with a reply are those in the last draft we sent this contact.
    const lastSent = (await this.sales.drafts.list({ status: "sent", limit: 200 })).find(
      (d) => d.channel === inbound.channel && normalizeAddress(d.channel, d.recipient) === normalizeAddress(inbound.channel, inbound.destination)
    );
    const techniqueIds = lastSent?.techniquesUsed.map((t) => t.id) ?? [];
    const timestamp = this.now().toISOString();
    const kinds: Array<"reply_received" | "positive_reply" | "negative_reply" | "not_interested"> = ["reply_received"];
    if (analysis.intent === "not_interested") kinds.push("not_interested");
    if (analysis.sentiment === "positive" || analysis.interestLevel === "high") kinds.push("positive_reply");
    else if (analysis.sentiment === "negative") kinds.push("negative_reply");
    for (const kind of kinds) {
      await this.sales.outcomes.record({
        id: randomUUID(),
        kind,
        leadId: lead?.id ?? null,
        threadKey: null,
        draftId: lastSent?.id ?? null,
        communicationId: inbound.id,
        channel: inbound.channel,
        industry: lead?.industry ?? null,
        techniqueIds,
        recordedBy: "system",
        notes: null,
        occurredAt: inbound.createdAt,
        createdAt: timestamp,
      });
    }
    for (const id of techniqueIds) {
      await this.sales.techniques.incrementPerformance(id, "replies");
      if (kinds.includes("positive_reply")) await this.sales.techniques.incrementPerformance(id, "positiveReplies");
    }
  }

  /** The most recent campaign email sent to this lead, if any: what their message is most likely answering. */
  private async campaignAnswered(leadId: string): Promise<DraftContext["answersCampaign"]> {
    try {
      const sent = (await this.sales.campaigns.messagesForLead(leadId)).filter((m) => m.sentAt).sort((a, b) => (b.sentAt ?? "").localeCompare(a.sentAt ?? ""));
      if (!sent[0]) return null;
      const campaign = await this.sales.campaigns.get(sent[0].campaignId);
      if (!campaign) return null;
      const variant = campaign.variants.find((v) => v.key === sent[0].variantKey);
      return { campaignId: campaign.id, campaignName: campaign.name, variantKey: sent[0].variantKey, variantName: variant?.name ?? "", step: sent[0].step };
    } catch {
      return null; // a label only; never block a reply over it
    }
  }

  private async save(args: {
    inbound: Communication | null;
    threadKey: string;
    mailboxAccountId: string | null;
    lead: LeadSnapshot | null;
    input: AgentInput;
    analysis: Analysis;
    composed: ComposedReply;
    practice: boolean;
    revisionOf: string | null;
    revisionInstruction: string | null;
    subjectOverride?: string | null;
  }): Promise<SalesDraft> {
    const { inbound, input, analysis, composed } = args;
    const timestamp = this.now().toISOString();
    const subject =
      input.channel === "email" ? args.subjectOverride ?? (inbound?.subject ? replySubject(inbound.subject) : replySubject(input.subject) ?? composed.subject ?? "Following up") : null;

    // Earlier drafts answering the same message are replaced by this one.
    if (inbound && !args.revisionOf) {
      for (const old of await this.sales.drafts.list({ inboundCommunicationId: inbound.id, status: ["pending", "saved"] })) {
        await this.sales.drafts.update({ ...old, status: "superseded", updatedAt: timestamp, decidedAt: timestamp });
        if (old.communicationId) await this.deps.comms.cancel(old.communicationId).catch(() => null);
      }
    }

    let communicationId: string | null = null;
    if (!args.practice) {
      const communication = await this.deps.comms.draft({
        channel: input.channel,
        destination: input.from,
        subject,
        body: composed.body,
        contactName: input.contactName,
        businessName: input.businessName,
        leadId: args.lead?.id ?? null,
        inReplyToId: inbound?.id ?? null,
      });
      communicationId = communication.id;
    }

    const answersCampaign = !args.practice && inbound && args.lead ? await this.campaignAnswered(args.lead.id) : null;
    const context: DraftContext = {
      practice: args.practice,
      answersCampaign,
      inboundSubject: input.subject,
      inboundBody: input.body.slice(0, 20_000),
      inboundFrom: input.from,
      historyCount: input.history.length,
      interestLevel: analysis.interestLevel,
      questions: analysis.questions,
      searchQuery: analysis.searchQuery,
      retrievalMode: composed.retrievalMode,
      productKnowledgeEmpty: composed.productKnowledgeEmpty,
    };
    const draft = await this.sales.drafts.create({
      id: randomUUID(),
      communicationId,
      inboundCommunicationId: inbound?.id ?? null,
      threadKey: args.threadKey,
      leadId: args.lead?.id ?? null,
      channel: input.channel,
      recipient: input.from,
      recipientName: input.contactName,
      businessName: input.businessName,
      mailboxAccountId: args.mailboxAccountId,
      subject,
      body: composed.body,
      originalBody: composed.body,
      intent: analysis.intent,
      sentiment: analysis.sentiment,
      objections: analysis.objections.map((o) => `${o.type}: ${o.quote}`),
      buyingSignals: analysis.buyingSignals,
      optOut: false,
      nextAction: composed.nextActionDetail ? `${composed.nextAction}: ${composed.nextActionDetail}` : composed.nextAction,
      explanation: composed.explanation,
      techniquesUsed: composed.techniques.map((t) => ({ id: t.id, name: t.name, category: t.category, sourceLabel: t.sourceLabel, sourceUrl: t.sourceUrl })),
      productFactsUsed: composed.facts.map((f) => ({ id: f.id, section: f.section, title: f.title })),
      warnings: composed.warnings,
      generator: "ai",
      model: composed.model,
      status: args.practice ? "saved" : "pending",
      feedback: null,
      feedbackNote: null,
      revisionOf: args.revisionOf,
      revisionInstruction: args.revisionInstruction,
      createdAt: timestamp,
      updatedAt: timestamp,
      decidedAt: null,
      context,
    });
    for (const technique of composed.techniques) await this.sales.techniques.incrementPerformance(technique.id, "timesUsed");
    await logSalesActivity(
      this.sales.activity,
      "response_agent",
      args.practice ? "practice_draft" : "draft_created",
      `${args.practice ? "Practice draft" : "Drafted a reply"} to ${input.contactName ?? input.from}${composed.techniques.length ? ` using ${composed.techniques.map((t) => t.name).join(", ")}` : ""}${composed.warnings.length ? ` — ${composed.warnings.length} warning(s)` : ""}.`,
      { subjectType: "draft", subjectId: draft.id, now: this.now }
    );
    return draft;
  }
}
