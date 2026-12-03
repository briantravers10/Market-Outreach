import type { SalesDraft, SalesOutcome, SalesRepositories, SalesTechnique } from "../types";

/**
 * Sales AI performance, computed from what actually happened: drafts the
 * owner approved, edited or rejected, and the outcomes recorded after them.
 *
 * Every rate carries its denominator, and groups too small to say anything
 * are marked as such. These are associations — which techniques were in the
 * replies that were followed by a meeting — not proof that the technique
 * caused it. The page says so next to the numbers.
 */

/** Below this many sent replies, a rate is shown but marked as too few to judge. */
export const MIN_SAMPLE = 10;

export interface Rate {
  numerator: number;
  denominator: number;
  /** Null when the denominator is zero. */
  value: number | null;
  smallSample: boolean;
}

function rate(numerator: number, denominator: number): Rate {
  return { numerator, denominator, value: denominator > 0 ? numerator / denominator : null, smallSample: denominator < MIN_SAMPLE };
}

export interface GroupStats {
  key: string;
  drafted: number;
  sent: number;
  edited: number;
  rejected: number;
  approvalRate: Rate;
  editRate: Rate;
  replyRate: Rate;
  positiveRate: Rate;
  meetings: number;
  demos: number;
  conversions: number;
}

export interface TechniqueStats extends GroupStats {
  id: string;
  name: string;
  category: string;
}

export interface SalesAnalytics {
  since: string;
  totals: GroupStats & { optOuts: number; aiSpendMicros: number; aiCalls: number; openProposals: number; inboundReplies: number };
  byChannel: GroupStats[];
  byIndustry: GroupStats[];
  /** Lifetime counters on each technique (from its first use). */
  byTechnique: TechniqueStats[];
  aiSpendByPurpose: Array<{ purpose: string; calls: number; costMicros: number }>;
}

interface Bucket {
  drafts: SalesDraft[];
  outcomes: SalesOutcome[];
}

function stats(key: string, bucket: Bucket): GroupStats {
  const decided = bucket.drafts.filter((d) => d.status === "sent" || d.status === "rejected");
  const sent = bucket.drafts.filter((d) => d.status === "sent");
  const edited = sent.filter((d) => d.body.trim() !== d.originalBody.trim());
  const rejected = bucket.drafts.filter((d) => d.status === "rejected");
  const sentIds = new Set(sent.map((d) => d.id));
  // A reply is credited to the sent draft it followed; each draft counts once.
  const repliedTo = new Set(bucket.outcomes.filter((o) => o.kind === "reply_received" && o.draftId && sentIds.has(o.draftId)).map((o) => o.draftId));
  const positive = new Set(bucket.outcomes.filter((o) => o.kind === "positive_reply" && o.draftId && sentIds.has(o.draftId)).map((o) => o.draftId));
  const count = (kind: SalesOutcome["kind"]) => bucket.outcomes.filter((o) => o.kind === kind).length;
  return {
    key,
    drafted: bucket.drafts.length,
    sent: sent.length,
    edited: edited.length,
    rejected: rejected.length,
    approvalRate: rate(sent.length, decided.length),
    editRate: rate(edited.length, sent.length),
    replyRate: rate(repliedTo.size, sent.length),
    positiveRate: rate(positive.size, sent.length),
    meetings: count("meeting_booked"),
    demos: count("demo_booked"),
    conversions: count("converted"),
  };
}

function techniqueStats(t: SalesTechnique): TechniqueStats {
  const decided = t.timesApproved + t.timesRejected;
  return {
    key: t.id,
    id: t.id,
    name: t.name,
    category: t.category,
    drafted: t.timesUsed,
    sent: t.timesApproved,
    edited: t.timesEdited,
    rejected: t.timesRejected,
    approvalRate: rate(t.timesApproved, decided),
    editRate: rate(t.timesEdited, t.timesApproved),
    replyRate: rate(Math.min(t.replies, t.timesApproved), t.timesApproved),
    positiveRate: rate(Math.min(t.positiveReplies, t.timesApproved), t.timesApproved),
    meetings: t.meetingsBooked,
    demos: t.demosBooked,
    conversions: t.conversions,
  };
}

export async function computeSalesAnalytics(repos: SalesRepositories, options: { sinceDays?: number; now?: Date } = {}): Promise<SalesAnalytics> {
  const now = options.now ?? new Date();
  const since = new Date(now.getTime() - (options.sinceDays ?? 30) * 86_400_000).toISOString();
  const drafts = (await repos.drafts.list({ limit: 5000 })).filter((d) => !d.context.practice && d.status !== "superseded" && d.createdAt >= since);
  const outcomes = await repos.outcomes.list({ since, limit: 10_000 });

  // Industry comes from the lead each draft was for.
  const industryOf = new Map<string, string>();
  for (const id of new Set(drafts.map((d) => d.leadId).filter(Boolean) as string[])) {
    const lead = await repos.leads.get(id);
    if (lead) industryOf.set(id, lead.industry);
  }
  const draftIndustry = (d: SalesDraft) => (d.leadId ? industryOf.get(d.leadId) : undefined) ?? "Not matched to a lead";
  const draftById = new Map(drafts.map((d) => [d.id, d]));

  const group = (keyOfDraft: (d: SalesDraft) => string, keyOfOutcome: (o: SalesOutcome) => string | null): GroupStats[] => {
    const buckets = new Map<string, Bucket>();
    const get = (k: string) => buckets.get(k) ?? (buckets.set(k, { drafts: [], outcomes: [] }), buckets.get(k)!);
    for (const d of drafts) get(keyOfDraft(d)).drafts.push(d);
    for (const o of outcomes) {
      const k = keyOfOutcome(o);
      if (k) get(k).outcomes.push(o);
    }
    return [...buckets.entries()].map(([k, b]) => stats(k, b)).sort((a, b) => b.sent - a.sent || b.drafted - a.drafted);
  };

  const [techniques, spend, aiCalls, openProposals] = await Promise.all([
    repos.techniques.list({ limit: 1000 }),
    repos.aiUsage.summarize(since),
    repos.aiUsage.callsSince(since),
    repos.proposals.list({ status: "open", limit: 500 }),
  ]);

  const totals = stats("All", { drafts, outcomes });
  return {
    since,
    totals: {
      ...totals,
      optOuts: outcomes.filter((o) => o.kind === "opted_out").length,
      aiSpendMicros: spend.reduce((sum, s) => sum + s.costMicros, 0),
      aiCalls,
      openProposals: openProposals.length,
      inboundReplies: outcomes.filter((o) => o.kind === "reply_received").length,
    },
    byChannel: group(
      (d) => (d.channel === "sms" ? "Text" : "Email"),
      (o) => (o.channel === "sms" ? "Text" : o.channel === "email" ? "Email" : null)
    ),
    byIndustry: group(draftIndustry, (o) => (o.draftId && draftById.has(o.draftId) ? draftIndustry(draftById.get(o.draftId)!) : o.industry ?? "Not matched to a lead")),
    byTechnique: techniques.filter((t) => t.timesUsed + t.timesApproved + t.timesRejected > 0).map(techniqueStats).sort((a, b) => b.sent - a.sent || b.drafted - a.drafted),
    aiSpendByPurpose: spend.sort((a, b) => b.costMicros - a.costMicros),
  };
}
