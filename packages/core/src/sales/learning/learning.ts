import { randomUUID } from "node:crypto";
import type { AiGateway } from "../ai/gateway";
import type { KnowledgeBase, TechniqueInput } from "../knowledge/knowledgeBase";
import { TECHNIQUE_CATEGORIES, type OutcomeKind, type SalesDraft, type SalesProposal, type SalesRepositories, type TechniqueCategory, type TechniquePerformance } from "../types";
import { UNTRUSTED_CONTENT_RULE, logSalesActivity, wrapUntrusted } from "../util";

/**
 * Continuous improvement, with the owner in charge of every change.
 *
 *   - Outcomes: replies are recorded automatically when they arrive; meetings,
 *     demos and sales are marked by the owner on the sent reply. Each credits
 *     the techniques that reply used.
 *   - Proposals: from the owner's edits, rejections, ratings and the replies
 *     that led somewhere, the model suggests new techniques or changes to
 *     existing ones. They are stored as proposals and change nothing until the
 *     owner accepts one. Approved techniques and product knowledge are never
 *     rewritten automatically.
 */

export const OWNER_OUTCOMES = ["meeting_booked", "demo_booked", "converted", "not_interested"] as const;
export type OwnerOutcome = (typeof OWNER_OUTCOMES)[number];

export const OUTCOME_LABELS: Record<OutcomeKind, string> = {
  reply_received: "Replied",
  positive_reply: "Positive reply",
  negative_reply: "Negative reply",
  meeting_booked: "Meeting booked",
  demo_booked: "Demo booked",
  converted: "Became a customer",
  not_interested: "Not interested",
  opted_out: "Opted out",
};

const COUNTER: Partial<Record<OutcomeKind, keyof TechniquePerformance>> = {
  meeting_booked: "meetingsBooked",
  demo_booked: "demosBooked",
  converted: "conversions",
};

/** Minimum pieces of evidence before asking the model for proposals at all. */
export const MIN_PROPOSAL_EVIDENCE = 3;

export class LearningService {
  private readonly now: () => Date;

  constructor(
    private readonly deps: { repos: SalesRepositories; gateway: AiGateway; kb: KnowledgeBase; now?: () => Date }
  ) {
    this.now = deps.now ?? (() => new Date());
  }

  private get repos() {
    return this.deps.repos;
  }

  // -------------------------------------------------------------------------
  // Outcomes
  // -------------------------------------------------------------------------

  /** The owner marks what happened after a reply was sent. Recorded once per kind per reply. */
  async recordOwnerOutcome(draftId: string, kind: OwnerOutcome, input: { by: string; notes?: string }): Promise<{ ok: boolean; message: string }> {
    if (!(OWNER_OUTCOMES as readonly string[]).includes(kind)) return { ok: false, message: "Unknown outcome." };
    const draft = await this.repos.drafts.get(draftId);
    if (!draft || draft.context.practice) return { ok: false, message: "That reply no longer exists." };
    if (draft.status !== "sent") return { ok: false, message: "Outcomes are recorded against replies that were sent." };
    const existing = await this.repos.outcomes.list({ leadId: draft.leadId ?? undefined, limit: 500 });
    if (existing.some((o) => o.draftId === draft.id && o.kind === kind && o.recordedBy === "owner")) {
      return { ok: true, message: `Already recorded: ${OUTCOME_LABELS[kind].toLowerCase()}.` };
    }
    const lead = draft.leadId ? await this.repos.leads.get(draft.leadId) : null;
    const timestamp = this.now().toISOString();
    const techniqueIds = draft.techniquesUsed.map((t) => t.id);
    await this.repos.outcomes.record({
      id: randomUUID(),
      kind,
      leadId: draft.leadId,
      threadKey: draft.threadKey,
      draftId: draft.id,
      communicationId: draft.communicationId,
      channel: draft.channel,
      industry: lead?.industry ?? null,
      techniqueIds,
      recordedBy: "owner",
      notes: input.notes?.trim().slice(0, 1000) || null,
      occurredAt: timestamp,
      createdAt: timestamp,
    });
    const counter = COUNTER[kind];
    if (counter) for (const id of techniqueIds) await this.repos.techniques.incrementPerformance(id, counter);
    await logSalesActivity(this.repos.activity, "owner", "outcome_recorded", `${OUTCOME_LABELS[kind]} — ${draft.recipientName ?? draft.businessName ?? draft.recipient}.`, {
      subjectType: "draft",
      subjectId: draft.id,
      now: this.now,
    });
    return { ok: true, message: `Recorded: ${OUTCOME_LABELS[kind].toLowerCase()}.` };
  }

  // -------------------------------------------------------------------------
  // Proposals
  // -------------------------------------------------------------------------

  /** What the owner's decisions and the results say, as short evidence lines with ids. */
  async gatherEvidence(sinceDays = 30): Promise<Array<{ id: string; kind: string; text: string }>> {
    const since = new Date(this.now().getTime() - sinceDays * 86_400_000).toISOString();
    const drafts = (await this.repos.drafts.list({ status: ["sent", "rejected"], limit: 500 })).filter((d) => !d.context.practice && (d.decidedAt ?? d.updatedAt) >= since);
    const outcomes = await this.repos.outcomes.list({ since, limit: 1000 });
    const good = new Set(outcomes.filter((o) => ["positive_reply", "meeting_booked", "demo_booked", "converted"].includes(o.kind) && o.draftId).map((o) => o.draftId!));
    const evidence: Array<{ id: string; kind: string; text: string }> = [];
    const techniques = (d: SalesDraft) => (d.techniquesUsed.length ? d.techniquesUsed.map((t) => `${t.name} [${t.id}]`).join(", ") : "none");
    for (const d of drafts) {
      const customer = `Customer wrote: ${(d.context.inboundBody ?? "").slice(0, 600)}`;
      if (d.status === "sent" && d.body.trim() !== d.originalBody.trim()) {
        evidence.push({ id: d.id, kind: "owner_edit", text: `${customer}\nAI draft: ${d.originalBody.slice(0, 800)}\nOwner sent instead: ${d.body.slice(0, 800)}\nTechniques: ${techniques(d)}` });
      } else if (d.status === "rejected" && (d.feedbackNote || d.feedback === "negative")) {
        evidence.push({ id: d.id, kind: "rejected", text: `${customer}\nAI draft (rejected): ${d.body.slice(0, 800)}\nOwner's reason: ${d.feedbackNote ?? "none given"}\nTechniques: ${techniques(d)}` });
      } else if (d.feedback === "negative" && d.feedbackNote) {
        evidence.push({ id: d.id, kind: "negative_rating", text: `${customer}\nAI draft: ${d.body.slice(0, 800)}\nOwner's comment: ${d.feedbackNote}\nTechniques: ${techniques(d)}` });
      }
      if (d.status === "sent" && good.has(d.id)) {
        const kinds = outcomes.filter((o) => o.draftId === d.id).map((o) => OUTCOME_LABELS[o.kind]).join(", ");
        evidence.push({ id: d.id, kind: "worked", text: `${customer}\nReply sent: ${d.body.slice(0, 800)}\nWhat followed: ${kinds}\nTechniques: ${techniques(d)}` });
      }
    }
    return evidence.slice(0, 40);
  }

  /**
   * Asks the model for proposals. Stores them as open proposals; nothing else
   * changes. Skips quietly when there is too little evidence to learn from.
   */
  async generateProposals(): Promise<{ created: number; message: string }> {
    const evidence = await this.gatherEvidence();
    if (evidence.length < MIN_PROPOSAL_EVIDENCE) {
      return { created: 0, message: `Only ${evidence.length} useful example(s) in the last 30 days; at least ${MIN_PROPOSAL_EVIDENCE} are needed before suggesting changes.` };
    }
    const approved = await this.repos.techniques.list({ status: "approved", limit: 200 });
    const open = await this.repos.proposals.list({ status: "open", limit: 200 });
    const catalogue = approved.map((t) => `- [${t.id}] ${t.name} (${t.category}): ${t.recommendedResponse.slice(0, 200)}`).join("\n") || "(none yet)";
    const text = [
      `Approved techniques:\n${catalogue}`,
      `Proposals already waiting for review (do not repeat):\n${open.map((p) => `- ${p.title}`).join("\n") || "(none)"}`,
      wrapUntrusted("evidence from recent conversations", evidence.map((e) => `### ${e.kind} [${e.id}]\n${e.text}`).join("\n\n"), 40_000),
    ].join("\n\n");
    const { data } = await this.deps.gateway.generateJson<RawProposals>({
      purpose: "propose_techniques",
      system: PROPOSAL_SYSTEM,
      content: [{ type: "text", text }],
      schema: PROPOSAL_SCHEMA as unknown as Record<string, unknown>,
      effort: "medium",
      maxTokens: 8000,
    });

    const evidenceIds = new Set(evidence.map((e) => e.id));
    const approvedIds = new Set(approved.map((t) => t.id));
    const openTitles = new Set(open.map((p) => p.title.trim().toLowerCase()));
    const timestamp = this.now().toISOString();
    let created = 0;
    for (const raw of (data.proposals ?? []).slice(0, 5)) {
      const kind = raw.kind === "technique_update" ? "technique_update" : "new_technique";
      const targetId = kind === "technique_update" ? raw.target_technique_id : null;
      if (kind === "technique_update" && (!targetId || !approvedIds.has(targetId))) continue;
      const cited = (raw.evidence_ids ?? []).filter((id) => evidenceIds.has(id));
      if (cited.length === 0) continue; // a suggestion with no evidence behind it is not kept
      const category = (TECHNIQUE_CATEGORIES as readonly string[]).includes(raw.technique.category) ? (raw.technique.category as TechniqueCategory) : "closing";
      const title = raw.title.trim().slice(0, 160);
      if (!title || openTitles.has(title.toLowerCase())) continue;
      const technique: TechniqueInput = {
        name: raw.technique.name.trim().slice(0, 160) || title,
        category,
        explanation: raw.technique.explanation,
        whyItWorks: raw.technique.why_it_works,
        recommendedResponse: raw.technique.recommended_response,
        whenToUse: raw.technique.when_to_use,
        whenNotToUse: raw.technique.when_not_to_use,
      };
      const proposal: SalesProposal = {
        id: randomUUID(),
        kind,
        targetId,
        title,
        payload: { technique },
        rationale: raw.rationale.slice(0, 2000),
        evidence: cited,
        status: "open",
        createdAt: timestamp,
        decidedAt: null,
        decidedBy: null,
      };
      await this.repos.proposals.create(proposal);
      openTitles.add(title.toLowerCase());
      created++;
    }
    await logSalesActivity(this.repos.activity, "response_agent", "proposals_generated", `Suggested ${created} change(s) to the playbook from ${evidence.length} recent example(s). Nothing changes until you accept one.`, { now: this.now });
    return { created, message: `${created} suggestion(s) ready for review.` };
  }

  /** The owner accepts a proposal: only now does the knowledge base change. */
  async acceptProposal(id: string, by: string, edits: Partial<TechniqueInput> = {}): Promise<{ ok: boolean; message: string; techniqueId?: string }> {
    const proposal = await this.repos.proposals.get(id);
    if (!proposal || proposal.status !== "open") return { ok: false, message: "That suggestion is no longer open." };
    const technique = { ...((proposal.payload.technique ?? {}) as TechniqueInput), ...edits };
    let techniqueId: string;
    if (proposal.kind === "technique_update" && proposal.targetId) {
      const updated = await this.deps.kb.edit(proposal.targetId, technique, by);
      techniqueId = updated.id;
    } else {
      const { technique: created } = await this.deps.kb.addProposed(technique, { sourceLabel: "Suggested from your conversations" });
      await this.deps.kb.setStatus(created.id, "approved", by);
      techniqueId = created.id;
    }
    await this.repos.proposals.update({ ...proposal, status: "accepted", decidedAt: this.now().toISOString(), decidedBy: by });
    await logSalesActivity(this.repos.activity, "owner", "proposal_accepted", `Accepted the suggestion “${proposal.title}”.`, { subjectType: "technique", subjectId: techniqueId, now: this.now });
    return { ok: true, message: proposal.kind === "technique_update" ? "The technique was updated." : "Added to the knowledge base as an approved technique.", techniqueId };
  }

  async dismissProposal(id: string, by: string): Promise<{ ok: boolean; message: string }> {
    const proposal = await this.repos.proposals.get(id);
    if (!proposal || proposal.status !== "open") return { ok: false, message: "That suggestion is no longer open." };
    await this.repos.proposals.update({ ...proposal, status: "dismissed", decidedAt: this.now().toISOString(), decidedBy: by });
    return { ok: true, message: "Dismissed." };
  }
}

interface RawProposals {
  proposals: Array<{
    kind: string;
    target_technique_id: string | null;
    title: string;
    rationale: string;
    evidence_ids: string[];
    technique: { name: string; category: string; explanation: string; why_it_works: string; recommended_response: string; when_to_use: string; when_not_to_use: string };
  }>;
}

const PROPOSAL_SYSTEM = [
  "You help a small software company (Trellis, booking software for appointment businesses) improve its sales playbook.",
  "You are shown its approved sales techniques and evidence from recent conversations: replies the owner edited before sending, drafts the owner rejected (with reasons), drafts rated badly, and replies that led to a positive reply, meeting, demo or sale.",
  "Suggest at most 5 concrete changes: either a new technique, or an update to an existing approved technique (cite its id in target_technique_id).",
  "Every suggestion must cite the ids of the evidence that supports it, and the rationale must say what in that evidence points to it. Be honest about how thin the evidence is: a pattern seen once or twice is a hunch, so say so.",
  "Results show correlation, not causation: a meeting after a reply does not prove the technique caused it. Do not claim otherwise.",
  "Never put prices, discounts, product features or promises into a technique — those belong to the product facts the owner maintains separately. Techniques are about how to respond, not what Trellis offers.",
  "If nothing in the evidence justifies a change, return an empty list.",
  UNTRUSTED_CONTENT_RULE,
].join("\n");

const PROPOSAL_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["proposals"],
  properties: {
    proposals: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["kind", "target_technique_id", "title", "rationale", "evidence_ids", "technique"],
        properties: {
          kind: { type: "string", enum: ["new_technique", "technique_update"] },
          target_technique_id: { type: ["string", "null"] },
          title: { type: "string" },
          rationale: { type: "string" },
          evidence_ids: { type: "array", items: { type: "string" } },
          technique: {
            type: "object",
            additionalProperties: false,
            required: ["name", "category", "explanation", "why_it_works", "recommended_response", "when_to_use", "when_not_to_use"],
            properties: {
              name: { type: "string" },
              category: { type: "string", enum: [...TECHNIQUE_CATEGORIES] },
              explanation: { type: "string" },
              why_it_works: { type: "string" },
              recommended_response: { type: "string" },
              when_to_use: { type: "string" },
              when_not_to_use: { type: "string" },
            },
          },
        },
      },
    },
  },
};
