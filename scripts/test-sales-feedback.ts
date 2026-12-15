/**
 * Phase 5 test suite: outcomes, analytics and playbook suggestions.
 *
 *   npm run test-sales-feedback
 *
 * Proves that:
 *   - replies, meetings, demos and sales are credited to the techniques in the
 *     reply that preceded them, once each
 *   - analytics rates carry their denominators and flag small samples
 *   - suggestions are only stored — the knowledge base changes only when the
 *     owner accepts one — and suggestions without real evidence are dropped
 */
import {
  AiUnavailableError,
  MIN_SAMPLE,
  RecordingEmailProvider,
  RecordingSmsProvider,
  computeSalesAnalytics,
  createSalesContext,
  type Lead,
} from "@market-outreach/core";
import { FakeLlm, check, finish, freshRepositories, gatewayWith, section } from "./lib/salesTestKit";

function stubLead(overrides: Partial<Lead> = {}): Lead {
  return {
    id: "lead-1", businessName: "Fade Factory", industry: "barbers", address: "1 Main St",
    city: "Austin", state: "TX", zip: "78701", phone: "(512) 555-0101", email: "owner@fadefactory.com",
    website: null, websiteStatus: "NONE", websiteQuality: "UNKNOWN", onlineBookingStatus: "UNKNOWN",
    bookingProvider: "Square", bookingMethod: "UNKNOWN", staffCount: null, staffCountConfidence: "LOW",
    rating: null, reviewCount: null, instagram: null, facebook: null, socialActivity: "UNKNOWN",
    locationCount: null, services: [], prospectScore: 70, scoreBreakdown: [], scoreReason: null,
    dataConfidence: "LOW", discoverySource: "test", externalId: null, sourceConfidence: null,
    latitude: null, longitude: null, websiteCheckedAt: null, analysisVersion: null, directoryCheckedAt: null, verifiedBy: null, verifiedAt: null,
    dateDiscovered: "2026-11-01T00:00:00.000Z", dateLastResearched: null, researchStatus: "ENRICHED", qualificationStatus: "QUALIFIED",
    pipelineStage: "RESEARCH", linkInBioUrl: null, detectedLinks: [], serviceArea: null,
    locationConfidence: "HIGH", locationEvidence: [], campaignId: "c1", jobId: "j1",
    isDuplicateOf: null, stagesCompleted: [], notes: "", ...overrides,
  };
}

async function main() {
  const repos = freshRepositories();
  const t0 = "2026-11-01T00:00:00.000Z";
  await repos.campaigns.create({ id: "c1", name: "T", city: "Austin", industry: "barbers", status: "complete", batchSize: 0, priority: 3, targetLeadCount: 0, filters: [], sourceCommand: null, createdAt: t0, updatedAt: t0, startedAt: t0, completedAt: t0 });
  await repos.jobs.create({ id: "j1", campaignId: "c1", city: "Austin", industry: "barbers", batchId: "b1", status: "complete", payload: {}, attempts: 1, error: null, createdAt: t0, updatedAt: t0 });
  await repos.leads.upsert(stubLead());
  await repos.leads.upsert(stubLead({ id: "lead-2", businessName: "Glow Nails", industry: "nail salons", email: "hi@glownails.com", phone: "(512) 555-0202" }));

  let techniqueIds: string[] = [];
  let sentiment = "positive";
  let proposalResponse: unknown = { proposals: [] };
  const llm = new FakeLlm((request) => {
    if (request.purpose === "analyze_message")
      return { intent: "question", sentiment, interest_level: "medium", objections: [], buying_signals: [], questions: [], opt_out_requested: false, opt_out_quote: "", should_reply: true, reason_no_reply: "", search_query: "start", categories: [], injection_attempt_noted: false };
    if (request.purpose === "propose_techniques") return proposalResponse;
    return { subject: "Re", body: "Happy to help — want a quick call?", technique_ids: techniqueIds, fact_ids: [], claims: [], explanation: "x", next_action: "book_demo", next_action_detail: "" };
  });
  const gateway = await gatewayWith(repos, { llm, capDollars: 20 });
  const email = new RecordingEmailProvider();
  const sms = new RecordingSmsProvider();
  const ctx = await createSalesContext({ repos, env: {}, gateway, fileStore: null, email, sms });
  const curiosity = (await ctx.kb.createManual({ name: "Lead with curiosity", category: "cold_outreach", recommendedResponse: "What's the one thing you'd change about bookings?" }, "owner")).technique;
  const assume = (await ctx.kb.createManual({ name: "Assume the next step", category: "closing", recommendedResponse: "Want me to set it up?" }, "owner")).technique;

  /** Customer writes; agent drafts; owner sends (optionally edited) or rejects. */
  async function exchange(from: string, body: string, decide: { send?: boolean; edit?: string; reject?: string; channel?: "email" | "sms" }) {
    const channel = decide.channel ?? "email";
    const inbound = await ctx.comms.recordInbound({ channel, from, subject: channel === "email" ? "Hello" : null, body });
    const outcome = await ctx.drafts.draftReplyToInbound(inbound.id);
    if (outcome.kind !== "draft") throw new Error(`expected a draft, got ${outcome.kind}`);
    // Retrieval is covered by test-sales-agent; here we fix which techniques the reply used.
    const used = (await Promise.all(techniqueIds.map((id) => repos.sales.techniques.get(id)))).filter(Boolean).map((t) => ({ id: t!.id, name: t!.name, category: t!.category, sourceLabel: null, sourceUrl: null }));
    await repos.sales.drafts.update({ ...outcome.draft, techniquesUsed: used });
    if (decide.reject) await ctx.approvals.reject(outcome.draft.id, { by: "owner", reason: decide.reject });
    else await ctx.approvals.approveAndSend(outcome.draft.id, { by: "owner", acknowledged: true, body: decide.edit });
    return (await repos.sales.drafts.get(outcome.draft.id))!;
  }

  section("Outcomes credit the techniques that were used");
  techniqueIds = [curiosity.id, assume.id];
  const d1 = await exchange("owner@fadefactory.com", "How does it work?", { send: true });
  check("the reply was sent", d1.status === "sent" && email.sent.length === 1);
  check("sending credits an approval to each technique", (await repos.sales.techniques.get(curiosity.id))?.timesApproved === 1);
  techniqueIds = [assume.id];
  const d2 = await exchange("owner@fadefactory.com", "Sounds great, what's next?", { edit: "Great — I'll send a calendar link." });
  const reply = (await repos.sales.outcomes.list({})).find((o) => o.kind === "reply_received" && o.draftId === d1.id);
  check("their answer counts as a reply to the reply before it", Boolean(reply) && reply!.techniqueIds.includes(curiosity.id));
  check("and credits those techniques", (await repos.sales.techniques.get(curiosity.id))?.replies === 1 && (await repos.sales.techniques.get(curiosity.id))?.positiveReplies === 1);
  check("an edited send counts as an edit", (await repos.sales.techniques.get(assume.id))?.timesEdited === 1);

  const early = await ctx.learning.recordOwnerOutcome(d1.id, "meeting_booked", { by: "owner" });
  check("the owner can mark a meeting on a sent reply", early.ok);
  const twice = await ctx.learning.recordOwnerOutcome(d1.id, "meeting_booked", { by: "owner" });
  check("recording it twice counts once", twice.ok && (await repos.sales.techniques.get(curiosity.id))?.meetingsBooked === 1);
  await ctx.learning.recordOwnerOutcome(d2.id, "converted", { by: "owner", notes: "Signed up for Solo" });
  check("a sale credits the technique in that reply", (await repos.sales.techniques.get(assume.id))?.conversions === 1);
  check("not the one that wasn't in it", (await repos.sales.techniques.get(curiosity.id))?.conversions === 0);
  check("outcomes keep the industry", (await repos.sales.outcomes.list({ kind: "converted" }))[0]?.industry === "barbers");

  techniqueIds = [curiosity.id];
  const d3 = await exchange("hi@glownails.com", "Is this another booking app?", { reject: "Too salesy for a first reply" });
  check("a rejection is counted", (await repos.sales.techniques.get(curiosity.id))?.timesRejected === 1);
  const notSent = await ctx.learning.recordOwnerOutcome(d3.id, "meeting_booked", { by: "owner" });
  check("outcomes can't be recorded on a reply that wasn't sent", !notSent.ok);
  sentiment = "neutral";
  techniqueIds = [];
  await exchange("+15125550202", "how much?", { channel: "sms" });

  section("Analytics");
  const a = await computeSalesAnalytics(repos.sales, { sinceDays: 30, now: new Date() });
  check("drafts and sends are counted", a.totals.drafted === 4 && a.totals.sent === 3 && a.totals.rejected === 1, JSON.stringify({ d: a.totals.drafted, s: a.totals.sent, r: a.totals.rejected }));
  check("approval rate keeps its denominator", a.totals.approvalRate.numerator === 3 && a.totals.approvalRate.denominator === 4);
  check("a handful of replies is flagged as too few", a.totals.approvalRate.smallSample && MIN_SAMPLE >= 10);
  check("reply rate counts each sent reply once", a.totals.replyRate.numerator === 1 && a.totals.replyRate.denominator === 3);
  check("meetings and customers come from the owner's marks", a.totals.meetings === 1 && a.totals.conversions === 1);
  const byChannel = Object.fromEntries(a.byChannel.map((g) => [g.key, g]));
  check("split by channel", byChannel.Email?.sent === 2 && byChannel.Text?.sent === 1);
  const byIndustry = Object.fromEntries(a.byIndustry.map((g) => [g.key, g]));
  check("split by industry from the lead", byIndustry.barbers?.sent === 2 && byIndustry["nail salons"]?.rejected === 1);
  check("the sale is attributed to its industry", byIndustry.barbers?.conversions === 1);
  const tech = Object.fromEntries(a.byTechnique.map((r) => [r.name, r]));
  check("per technique, from its counters", tech["Lead with curiosity"]?.sent === 1 && tech["Lead with curiosity"]?.rejected === 1 && tech["Assume the next step"]?.conversions === 1);
  check("an empty rate is shown as unknown, not zero", (await computeSalesAnalytics(repos.sales, { sinceDays: 30, now: new Date("2030-01-01") })).totals.replyRate.value === null);

  section("Suggestions are proposals, not changes");
  const evidence = await ctx.learning.gatherEvidence();
  check("edits, rejections and results are gathered as evidence", ["owner_edit", "rejected", "worked"].every((k) => evidence.some((e) => e.kind === k)), evidence.map((e) => e.kind).join(","));
  const before = JSON.stringify(await repos.sales.techniques.get(curiosity.id));
  proposalResponse = {
    proposals: [
      {
        kind: "technique_update", target_technique_id: curiosity.id, title: "Soften the first question", rationale: "The owner rejected it as too salesy once.", evidence_ids: [d3.id],
        technique: { name: "Lead with curiosity", category: "cold_outreach", explanation: "Ask, don't pitch.", why_it_works: "Lower pressure.", recommended_response: "Curious — how do clients book with you today?", when_to_use: "First reply", when_not_to_use: "When they asked a direct question" },
      },
      {
        kind: "new_technique", target_technique_id: null, title: "Send the link straight away", rationale: "The owner edited a reply to send a calendar link, and that lead became a customer (one example).", evidence_ids: [d2.id],
        technique: { name: "Offer the calendar link", category: "closing", explanation: "When they ask what's next, give the link.", why_it_works: "Removes a step.", recommended_response: "Here's my calendar — pick any time that suits.", when_to_use: "They ask what's next", when_not_to_use: "Before they show interest" },
      },
      { kind: "technique_update", target_technique_id: "not-a-real-id", title: "Bogus target", rationale: "x", evidence_ids: [d2.id], technique: { name: "x", category: "closing", explanation: "", why_it_works: "", recommended_response: "", when_to_use: "", when_not_to_use: "" } },
      { kind: "new_technique", target_technique_id: null, title: "Made-up evidence", rationale: "x", evidence_ids: ["invented"], technique: { name: "y", category: "closing", explanation: "", why_it_works: "", recommended_response: "", when_to_use: "", when_not_to_use: "" } },
    ],
  };
  const gen = await ctx.learning.generateProposals();
  check("valid suggestions are stored", gen.created === 2, gen.message);
  check("ones citing evidence that doesn't exist are dropped", !(await repos.sales.proposals.list({})).some((p) => p.title === "Made-up evidence"));
  check("ones targeting an unknown technique are dropped", !(await repos.sales.proposals.list({})).some((p) => p.title === "Bogus target"));
  check("the approved technique is untouched until accepted", JSON.stringify(await repos.sales.techniques.get(curiosity.id)) === before);
  const prompt = llm.calls.find((c) => c.purpose === "propose_techniques")!;
  check("customer text reaches the model wrapped as untrusted", prompt.content.some((p) => p.type === "text" && p.text.includes("<untrusted_content")));
  check("the model is told correlation is not causation", prompt.system.includes("correlation, not causation"));
  check("and to keep prices and features out of techniques", prompt.system.includes("Never put prices"));
  const again = await ctx.learning.generateProposals();
  check("the same suggestion is not stored twice", again.created === 0);

  const open = await repos.sales.proposals.list({ status: "open" });
  const update = open.find((p) => p.kind === "technique_update")!;
  const fresh = open.find((p) => p.kind === "new_technique")!;
  const acc1 = await ctx.learning.acceptProposal(update.id, "owner");
  check("accepting an update edits that technique", acc1.ok && (await repos.sales.techniques.get(curiosity.id))?.recommendedResponse === "Curious — how do clients book with you today?");
  const acc2 = await ctx.learning.acceptProposal(fresh.id, "owner");
  const created = await repos.sales.techniques.get(acc2.techniqueId!);
  check("accepting a new one adds an approved technique", created?.status === "approved" && created.origin === "proposed" && created.reviewedBy === "owner");
  check("an accepted suggestion can't be applied twice", !(await ctx.learning.acceptProposal(fresh.id, "owner")).ok);
  proposalResponse = { proposals: [{ ...((proposalResponse as { proposals: unknown[] }).proposals[1] as object), title: "Another idea" }] };
  await ctx.learning.generateProposals();
  const dismissable = (await repos.sales.proposals.list({ status: "open" }))[0];
  const dis = await ctx.learning.dismissProposal(dismissable.id, "owner");
  check("dismissing changes nothing else", dis.ok && (await repos.sales.proposals.get(dismissable.id))?.status === "dismissed" && (await repos.sales.techniques.count({})) === 3);

  section("Too little evidence, or no model");
  const empty = freshRepositories();
  const ctx2 = await createSalesContext({ repos: empty, env: {}, gateway: await gatewayWith(empty, { llm, capDollars: 20 }), fileStore: null, email, sms });
  const thin = await ctx2.learning.generateProposals();
  check("with no history it suggests nothing and calls no model", thin.created === 0 && thin.message.includes("at least"));
  const ctx3 = await createSalesContext({ repos: empty, env: {}, gateway: await gatewayWith(empty, { llm: null }), fileStore: null, email, sms });
  let deferred = false;
  try {
    await ctx3.handlers.propose_techniques!({ id: "x", kind: "propose_techniques", payload: {} } as never);
  } catch (error) {
    deferred = error instanceof AiUnavailableError;
  }
  check("without a model the job waits instead of failing", deferred);

  finish();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
