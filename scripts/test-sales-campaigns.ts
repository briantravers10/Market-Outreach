/**
 * Email campaign test suite.
 *
 *   npm run test-sales-campaigns
 *
 * Microsoft Graph, the model and the CRM are replaced by scripted fakes, so
 * this proves what the campaign code does with them:
 *   - only reachable leads are picked: an email address, never contacted,
 *     not opted out, not already in a campaign; best score first
 *   - leads are split evenly between the versions
 *   - every email waits for approval; "approve all" skips ones with warnings
 *   - nothing goes out with a placeholder where the postal address belongs
 *   - approved emails go from the owner's mailbox, one at a time, inside the
 *     sending hours, spaced out and under the daily limit
 *   - an email changed after approval, or to someone who has since said stop,
 *     is not sent
 *   - follow-ups are written only for people who have not replied
 *   - results count each business once and say "not enough data" honestly
 *   - the CRM gets positive replies, and won deals credit the version
 */
import {
  ADDRESS_PLACEHOLDER,
  SENDER_ADDRESS_KEY,
  connectMailbox,
  createSalesContext,
  judge,
  hasFooter,
  runSalesWorker,
  sendingGapMs,
  withinSendingWindow,
  DEFAULT_CAMPAIGN_SETTINGS,
  type CampaignCrm,
  type Lead,
  type SalesHttpTransport,
  type SalesOutcome,
  type VariantResult,
} from "@market-outreach/core";
import { FakeLlm, check, finish, freshRepositories, gatewayWith, section } from "./lib/salesTestKit";

interface Call {
  url: URL;
  method: string;
  body: string;
}

const ENV = {
  MICROSOFT_CLIENT_ID: "ms-client",
  MICROSOFT_CLIENT_SECRET: "ms-secret",
  SALES_TOKEN_ENCRYPTION_KEY: "b".repeat(64),
};

function stubLead(overrides: Partial<Lead> = {}): Lead {
  return {
    id: "lead-x", businessName: "Shop", industry: "barbers", address: "1 Main St",
    city: "Miami", state: "FL", zip: "33101", phone: null, email: null,
    website: null, websiteStatus: "NONE", websiteQuality: "UNKNOWN", onlineBookingStatus: "UNKNOWN",
    bookingProvider: null, bookingMethod: "UNKNOWN", staffCount: null, staffCountConfidence: "LOW",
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

function variant(key: string, sent: number, positive: number, replied = positive): VariantResult {
  return {
    key, name: `V${key}`, approach: "", written: sent, waiting: 0, approved: 0, sent, replied, positive,
    negative: 0, optedOut: 0, meetings: 0, demos: 0, won: 0,
    replyRate: sent ? replied / sent : null, positiveRate: sent ? positive / sent : null, enoughData: sent >= 30,
  };
}

async function main() {
  section("Sending hours and judging");
  const settings = { ...DEFAULT_CAMPAIGN_SETTINGS };
  // 2026-12-02 is a Wednesday. Miami is UTC-5 in December.
  check("10am Eastern on a weekday is inside the hours", withinSendingWindow(new Date("2026-12-02T15:00:00Z"), settings));
  check("7am Eastern is outside", !withinSendingWindow(new Date("2026-12-02T12:00:00Z"), settings));
  check("6pm Eastern is outside", !withinSendingWindow(new Date("2026-12-02T23:00:00Z"), settings));
  check("Saturday is outside when weekdays only", !withinSendingWindow(new Date("2026-12-05T15:00:00Z"), settings));
  check("Saturday is fine when weekends are allowed", withinSendingWindow(new Date("2026-12-05T15:00:00Z"), { ...settings, weekdaysOnly: false }));
  check("30 a day over 8 hours means one every 16 minutes", sendingGapMs(settings) === 16 * 60_000);
  check("nothing sent: says so", judge([variant("A", 0, 0), variant("B", 0, 0)]).verdict === "Nothing sent yet.");
  const small = judge([variant("A", 10, 3), variant("B", 10, 0)]);
  check("too few sent: 'not enough data', never a winner", !small.confident && small.verdict.startsWith("Not enough data yet"), small.verdict);
  const close = judge([variant("A", 40, 4), variant("B", 40, 3)]);
  check("a small lead is 'ahead', not 'clearly'", !close.confident && close.leaderKey === "A" && close.verdict.includes("not by enough"), close.verdict);
  const clear = judge([variant("A", 50, 10), variant("B", 50, 1)]);
  check("a big lead with enough sent is a clear winner", clear.confident && clear.leaderKey === "A", clear.verdict);
  check("no positives anywhere: says so", judge([variant("A", 40, 0), variant("B", 40, 0)]).verdict.startsWith("No positive replies"));

  // ---------------------------------------------------------------------------
  const repos = freshRepositories();
  const t0 = "2026-11-01T00:00:00.000Z";
  await repos.campaigns.create({ id: "c1", name: "T", city: "Miami", industry: "barbers", status: "complete", batchSize: 0, priority: 3, targetLeadCount: 0, filters: [], sourceCommand: null, createdAt: t0, updatedAt: t0, startedAt: t0, completedAt: t0 });
  await repos.jobs.create({ id: "j1", campaignId: "c1", city: "Miami", industry: "barbers", batchId: "b1", status: "complete", payload: {}, attempts: 1, error: null, createdAt: t0, updatedAt: t0 });
  for (let i = 1; i <= 8; i += 1) {
    await repos.leads.upsert(stubLead({ id: `lead-${i}`, businessName: `Shop ${i}`, email: `owner${i}@shop${i}.test`, prospectScore: 100 - i }));
  }
  await repos.leads.upsert(stubLead({ id: "lead-noemail", businessName: "No Email", email: null, prospectScore: 99 }));
  await repos.leads.upsert(stubLead({ id: "lead-stop", businessName: "Said Stop", email: "stop@said.test", prospectScore: 99 }));
  await repos.leads.upsert(stubLead({ id: "lead-low", businessName: "Low Score", email: "low@score.test", prospectScore: 20 }));
  await repos.sales.optOuts.add({ id: "oo1", channel: "email", address: "stop@said.test", leadId: "lead-stop", reason: "asked", sourceCommunicationId: null, createdBy: "owner", createdAt: t0 });

  let clock = new Date("2026-12-02T15:00:00Z");
  const now = () => clock;
  const calls: Call[] = [];
  const sent: Array<{ to: string; subject: string; body: string }> = [];
  const http = (async (raw: string, init?: { method?: string; body?: string }) => {
    const call: Call = { url: new URL(raw), method: init?.method ?? "GET", body: init?.body ?? "" };
    calls.push(call);
    const reply = (status: number, body: unknown) => ({ ok: status < 400, status, text: async () => (body === "" ? "" : JSON.stringify(body)) });
    if (call.url.hostname === "login.microsoftonline.com") return reply(200, { access_token: "m-access", refresh_token: "m-refresh", expires_in: 3600 });
    if (call.url.hostname === "graph.microsoft.com" && call.url.pathname === "/v1.0/me") return reply(200, { mail: "brian@travers.test", displayName: "Brian" });
    if (call.url.hostname === "graph.microsoft.com" && call.url.pathname.endsWith("/mailFolders/inbox/messages")) return reply(200, { value: [] });
    if (call.url.hostname === "graph.microsoft.com" && call.url.pathname.endsWith("/sendMail")) {
      const parsed = JSON.parse(call.body) as { message: { subject: string; body: { content: string }; toRecipients: Array<{ emailAddress: { address: string } }> } };
      sent.push({ to: parsed.message.toRecipients[0].emailAddress.address, subject: parsed.message.subject, body: parsed.message.body.content });
      return reply(202, "");
    }
    return reply(404, { error: `unrouted ${call.method} ${call.url.pathname}` });
  }) as unknown as SalesHttpTransport;

  let n = 0;
  const llm = new FakeLlm((request) => {
    if (request.purpose === "compose_outreach" || request.purpose === "compose_follow_up") {
      n += 1;
      const follow = request.purpose === "compose_follow_up";
      return {
        subject: follow ? "Re: bookings" : `Bookings at your shop (${n})`,
        body: follow ? "Just bumping this up in case it got buried. Worth a quick look?" : "Hi, quick question: how do clients book with you today? Trellis takes bookings for you. Worth a look?",
        technique_ids: [], fact_ids: [], claims: [], explanation: "Short question.", next_action: "wait", next_action_detail: "",
      };
    }
    if (request.purpose === "analyze_message") {
      return {
        intent: "question", sentiment: "positive", interest_level: "high", objections: [], buying_signals: ["asked for more"],
        questions: ["Tell me more"], opt_out_requested: false, opt_out_quote: "", should_reply: true, reason_no_reply: "",
        search_query: "how it works", categories: ["closing"], injection_attempt_noted: false,
      };
    }
    if (request.purpose === "learn_from_edit") {
      return {
        what_changed: "The owner cut it to one line and asked a direct question.", classification: "reusable_technique", reason: "Applies to any first email.",
        lesson: { name: "Open with one direct question", category: "not-a-category", explanation: "Keep first emails to one line.", why_it_works: "Easy to answer.", example_objection: "", recommended_response: "Different words entirely.", when_to_use: "First contact.", when_not_to_use: "Replies." },
      };
    }
    if (request.purpose === "compose_reply") {
      return { subject: "Re", body: "Happy to. Trellis takes bookings for you online. Want a 10-minute look this week?", technique_ids: [], fact_ids: [], claims: [], explanation: "Answered and offered a call.", next_action: "book_demo", next_action_detail: "" };
    }
    return new Error(`unexpected purpose ${request.purpose}`);
  });
  const gateway = await gatewayWith(repos, { llm, capDollars: 20 });

  const crmPushed: string[] = [];
  const crmLogged: string[] = [];
  const deals = new Map<string, { id: string; status: string }>();
  const crm: CampaignCrm = {
    async pushLead(lead) {
      crmPushed.push(lead.id);
      deals.set(lead.id, { id: `deal-${lead.id}`, status: "open" });
    },
    async logCall(leadId, detail) {
      crmLogged.push(`${leadId}:${detail.subject}`);
      return { logged: true, reason: "" };
    },
    async getRecords(leadId) {
      const d = deals.get(leadId);
      return d ? [{ externalDealId: d.id }] : [];
    },
    async dealStatus(dealId) {
      return [...deals.values()].find((d) => d.id === dealId)?.status ?? null;
    },
  };

  const ctx = await createSalesContext({ repos, env: ENV, gateway, fileStore: null, http, now, campaignCrm: crm });
  await ctx.product.create({ section: "features", title: "Bookings", body: "Trellis takes bookings for you online, day and night." }, "owner");
  const work = () => runSalesWorker(ctx, { workerId: "test", timeBudgetMs: 20_000, limit: 100 });

  section("Picking leads and splitting them");
  const created = await ctx.campaigns.create({ name: "Miami test", audience: { size: 6, minScore: 50 }, createdBy: "owner" });
  check("a campaign is created", created.ok && Boolean(created.campaign), created.message);
  const campaign = created.campaign!;
  const jobs = await repos.sales.jobs.list({ kind: "draft_campaign_email" });
  const picked = jobs.map((j) => (j.payload as { leadId: string }).leadId).sort();
  check("six emails are queued", jobs.length === 6);
  check("the best-scoring reachable leads are picked", picked.join(",") === "lead-1,lead-2,lead-3,lead-4,lead-5,lead-6", picked.join(","));
  check("no address, opted out and low score are left out", !picked.includes("lead-noemail") && !picked.includes("lead-stop") && !picked.includes("lead-low"));
  const perVersion = ["A", "B", "C"].map((k) => jobs.filter((j) => (j.payload as { variantKey: string }).variantKey === k).length);
  check("split evenly, two per version", perVersion.join(",") === "2,2,2", perVersion.join(","));
  check("nothing is written or sent yet", (await repos.sales.campaigns.listMessages(campaign.id)).length === 0 && sent.length === 0);

  section("Writing the emails");
  await work();
  const messages = await repos.sales.campaigns.listMessages(campaign.id);
  check("all six are written", messages.length === 6);
  check("the campaign waits for you", (await repos.sales.campaigns.get(campaign.id))?.status === "ready");
  const firstDraft = (await repos.sales.drafts.get(messages[0].draftId))!;
  check("each email is a draft waiting for approval", firstDraft.status === "pending");
  check("the footer has an opt-out line", /reply "stop"/.test(firstDraft.body));
  check("with no postal address yet, a placeholder and a warning", firstDraft.body.includes(ADDRESS_PLACEHOLDER) && firstDraft.warnings.some((w) => w.startsWith("No postal address")));
  check("campaign emails stay out of the replies inbox", (await repos.sales.drafts.count({ status: "pending", campaign: "exclude" })) === 0);
  check("and are found as campaign emails", (await repos.sales.drafts.count({ status: "pending", campaign: "only" })) === 6);
  const progress = await ctx.campaigns.progress(campaign.id);
  check("progress counts six waiting", progress.written === 6 && progress.waiting === 6 && progress.sent === 0, JSON.stringify(progress));

  section("Approving");
  const blocked = await ctx.campaigns.approve(campaign.id, { by: "owner" });
  check("'approve all' leaves emails with warnings alone", !blocked.ok && blocked.message.includes("6 with warnings"), blocked.message);
  await repos.settings.set(SENDER_ADDRESS_KEY, "Travers Group LLC, PO Box 1, Miami FL 33101");
  const filled = await ctx.campaigns.fillSenderAddress("Travers Group LLC, PO Box 1, Miami FL 33101");
  check("saving the address fills it into the written emails", filled === 6);
  const refreshed = (await repos.sales.drafts.get(messages[0].draftId))!;
  check("the placeholder and its warning are gone", !refreshed.body.includes(ADDRESS_PLACEHOLDER) && refreshed.body.includes("PO Box 1") && refreshed.warnings.length === 0);
  const approved = await ctx.campaigns.approve(campaign.id, { by: "owner" });
  check("'approve all' now approves six", approved.ok && approved.message.startsWith("Approved 6"), approved.message);
  check("the campaign is sending", (await repos.sales.campaigns.get(campaign.id))?.status === "sending");
  check("approval alone sends nothing", sent.length === 0);

  section("Sending: needs your mailbox");
  const noMailbox = await ctx.campaigns.sendDue();
  check("without a mailbox nothing is sent", sent.length === 0 && /Nothing can be sent/.test(noMailbox), noMailbox);
  check("and the campaign says why", ((await repos.sales.campaigns.get(campaign.id))?.note ?? "").includes("connect Outlook"));
  const outlook = await connectMailbox({ repos, box: ctx.box, env: ENV, http, now, queue: ctx.queue }, "outlook", "CODE", "https://app.test/cb");
  check("Outlook connects", outlook.provider === "outlook" && outlook.status === "connected");

  section("A test copy to yourself");
  const testDraft = (await repos.sales.campaigns.listQueued(1))[0];
  const test = await ctx.approvals.sendTestToSelf(testDraft.draftId, { by: "owner" });
  check("the test goes to your own address only", test.ok && sent.length === 1 && sent[0].to === "brian@travers.test", test.message);
  check("marked as a test, naming who it is for", sent[0].subject.startsWith("[Test] ") && sent[0].body.includes("It was sent only to you"));
  check("the business is not emailed and nothing is marked sent", !(await repos.sales.campaigns.getMessage(testDraft.draftId))?.sentAt && (await repos.sales.drafts.get(testDraft.draftId))?.status === "pending");
  sent.length = 0;

  section("Sending: paced through the day");
  const r1 = await ctx.campaigns.sendDue();
  check("one email goes out", sent.length === 1, r1);
  check("from Outlook, as a new email", calls.some((c) => c.url.pathname.endsWith("/sendMail")));
  check("with the footer: address and how to stop", sent[0].body.includes("PO Box 1") && sent[0].body.includes('reply "stop"'));
  check("the warning-free subject is kept", sent[0].subject.startsWith("Bookings at your shop"));
  check("the campaign note is cleared once sending works", !(await repos.sales.campaigns.get(campaign.id))?.note);
  const r2 = await ctx.campaigns.sendDue();
  check("the next one waits for the gap", sent.length === 1 && r2.includes("Spacing"), r2);
  clock = new Date(clock.getTime() + 17 * 60_000);
  await ctx.campaigns.sendDue();
  check("after the gap, the next goes", sent.length === 2);
  clock = new Date("2026-12-02T23:30:00Z");
  await ctx.campaigns.sendDue();
  check("nothing goes out after hours", sent.length === 2);

  section("Changed or opted out after approval");
  clock = new Date("2026-12-03T15:00:00Z");
  const queued = await repos.sales.campaigns.listQueued(10);
  const editMe = queued[0];
  const footerOf = (body: string) => body.slice(body.lastIndexOf("\n\n--\n"));
  const editMeBefore = (await repos.sales.drafts.get(editMe.draftId))!;
  // Changed behind the approval's back (another tab, a direct edit): caught at send time.
  await ctx.approvals.saveEdits(editMe.draftId, { by: "owner", body: `Different words entirely.${footerOf(editMeBefore.body)}`, subject: "Hello" });
  const r3 = await ctx.campaigns.sendDue();
  check("an email edited after approval is not sent", sent.length === 2 && r3.includes("Changed after approval"), r3);
  check("it goes back to waiting", !(await repos.sales.campaigns.getMessage(editMe.draftId))?.approvedAt);

  const saved = await ctx.campaigns.saveEdit(editMe.draftId, { by: "owner", body: "Different words entirely.", subject: "Hello" });
  const afterSave = (await repos.sales.drafts.get(editMe.draftId))!;
  check("saving an edit with the footer deleted puts the footer back", saved.ok && afterSave.body.startsWith("Different words entirely.") && afterSave.body.includes("PO Box 1") && afterSave.body.includes('reply "stop"'), afterSave.body);
  await ctx.campaigns.saveEdit(editMe.draftId, { by: "owner", body: `Different words entirely.\n\n--\nSomewhere else\nNo opt-out here`, subject: "Hello" });
  const afterSwap = (await repos.sales.drafts.get(editMe.draftId))!;
  check("a changed footer is replaced by the standard one", !afterSwap.body.includes("Somewhere else") && afterSwap.body.includes("PO Box 1"), afterSwap.body);
  check("hasFooter spots a missing footer", !hasFooter("Just words.") && !hasFooter("Words.\n\n--\nAddress only") && hasFooter(afterSwap.body));
  const stopMe = (await repos.sales.campaigns.listQueued(10))[0];
  const stopDraft = (await repos.sales.drafts.get(stopMe.draftId))!;
  await repos.sales.optOuts.add({ id: "oo2", channel: "email", address: stopDraft.recipient, leadId: stopMe.leadId, reason: "asked", sourceCommunicationId: null, createdBy: "owner", createdAt: clock.toISOString() });
  const r4 = await ctx.campaigns.sendDue();
  check("someone who said stop after approval is not emailed", sent.length === 2 && !sent.some((s) => s.to === stopDraft.recipient), r4);
  check("and the email records why", Boolean((await repos.sales.campaigns.getMessage(stopMe.draftId))?.error));

  section("Learning from your edits to campaign emails");
  const learned = await ctx.editLearning!.learnFromEdit(editMe.draftId);
  const learnCall = llm.calls.filter((c) => c.purpose === "learn_from_edit").at(-1);
  check("an edit to a campaign email is studied", learned.classification === "reusable_technique" && Boolean(learned.lessonId), learned.summary);
  check("as outreach, not as a reply to a customer", Boolean(learnCall && learnCall.system.includes("first-contact sales email") && JSON.stringify(learnCall.content).includes("there is no customer message")));
  check("our footer is not mistaken for your wording", Boolean(learnCall && !JSON.stringify(learnCall.content).includes("PO Box 1")));
  const lesson = learned.lessonId ? await repos.sales.techniques.get(learned.lessonId) : null;
  check("the lesson is filed under cold outreach and waits for your review", lesson?.category === "cold_outreach" && lesson?.status === "pending_review", `${lesson?.category} ${lesson?.status}`);

  section("Pause and daily limit");
  await ctx.campaigns.setStatus(campaign.id, "paused", "owner");
  clock = new Date(clock.getTime() + 60 * 60_000);
  await ctx.campaigns.sendDue();
  check("a paused campaign sends nothing", sent.length === 2);
  await ctx.campaigns.setStatus(campaign.id, "sending", "owner");
  const c = (await repos.sales.campaigns.get(campaign.id))!;
  await repos.sales.campaigns.update({ ...c, settings: { ...c.settings, dailyLimit: 1 } });
  await ctx.campaigns.sendDue();
  check("resumed, it sends again", sent.length === 3);
  clock = new Date(clock.getTime() + 3 * 60 * 60_000);
  await ctx.campaigns.sendDue();
  check("but never more than the daily limit in 24 hours", sent.length === 3);

  section("Follow-ups");
  const sentMessages = (await repos.sales.campaigns.listMessages(campaign.id)).filter((m) => m.sentAt);
  check("three first emails were sent", sentMessages.length === 3);
  const replier = sentMessages[0];
  const replierDraft = (await repos.sales.drafts.get(replier.draftId))!;
  const inbound = await ctx.comms.recordInbound({ channel: "email", from: replierDraft.recipient, subject: "Re: bookings", body: "Yes, interested — tell me more." });
  const replyOutcome = await ctx.drafts.draftReplyToInbound(inbound.id);
  const replyDraft = replyOutcome.kind === "draft" ? replyOutcome.draft : null;
  check("their reply gets a drafted answer", Boolean(replyDraft), replyOutcome.kind);
  check("labelled with the campaign and version it answers", replyDraft?.context.answersCampaign?.campaignId === campaign.id && replyDraft?.context.answersCampaign?.variantKey === replier.variantKey, JSON.stringify(replyDraft?.context.answersCampaign));
  check("the AI saw the campaign email it is answering", llm.calls.some((c) => c.purpose === "compose_reply" && JSON.stringify(c.content).includes("how do clients book with you today")));
  check("the reply draft shows in your replies inbox", (await repos.sales.drafts.count({ status: "pending", campaign: "exclude" })) === 1);
  const record = async (kind: SalesOutcome["kind"], leadId: string) =>
    repos.sales.outcomes.record({ id: `${kind}-${leadId}-${Math.random()}`, kind, leadId, threadKey: null, draftId: null, communicationId: null, channel: "email", industry: "barbers", techniqueIds: [], recordedBy: "system", notes: null, occurredAt: clock.toISOString(), createdAt: clock.toISOString() });
  await record("reply_received", replier.leadId);
  await record("positive_reply", replier.leadId);
  await record("positive_reply", replier.leadId); // counted once per business
  clock = new Date(clock.getTime() + 5 * 86_400_000);
  const fq = await ctx.campaigns.queueFollowUps();
  check("follow-ups are queued for the two who did not reply", fq.includes("2 follow-up"), fq);
  await work();
  const follow = (await repos.sales.campaigns.listMessages(campaign.id)).filter((m) => m.step === "follow_up");
  check("two follow-ups are written", follow.length === 2);
  check("none to the person who replied", !follow.some((m) => m.leadId === replier.leadId));
  check("follow-ups wait for approval too", follow.every((m) => !m.approvedAt));
  check("asking again does not write them twice", (await ctx.campaigns.queueFollowUps()) === "No follow-ups due.");
  const lateReplier = follow[0];
  for (const q of await repos.sales.campaigns.listQueued(50)) await ctx.campaigns.unapprove(q.draftId); // only the follow-up is in play
  await ctx.campaigns.approve(campaign.id, { by: "owner", draftIds: [lateReplier.draftId], acknowledged: true });
  const lateDraft = (await repos.sales.drafts.get(lateReplier.draftId))!;
  await record("reply_received", lateReplier.leadId);
  const beforeLate = sent.length;
  const dropped = await ctx.campaigns.sendDue();
  check("a follow-up is dropped if they reply after it was approved", sent.length === beforeLate && dropped.includes("follow-up dropped"), dropped);
  check("and it is cancelled, not left waiting", (await repos.sales.drafts.get(lateDraft.id))?.status === "rejected");

  section("Results");
  const results = (await ctx.campaigns.results(campaign.id))!;
  const replierVersion = results.variants.find((v) => v.key === replier.variantKey)!;
  check("the reply is credited to the version that started it", replierVersion.replied === 1 && replierVersion.positive === 1, JSON.stringify(replierVersion));
  check("a business is counted once however many times it replied", results.totals.positive === 1);
  check("three sent in total", results.totals.sent === 3);
  check("with so few sent it says 'not enough data yet'", results.verdict.startsWith("Not enough data yet") && !results.confident, results.verdict);

  section("CRM");
  await ctx.campaigns.syncCrm();
  check("a positive reply puts the lead in the CRM", crmPushed.includes(replier.leadId));
  check("and logs the reply against it", crmLogged.some((l) => l.startsWith(`${replier.leadId}:Positive reply`)));
  check("leads who did not reply are not pushed", crmPushed.length === 1);
  deals.get(replier.leadId)!.status = "won";
  await ctx.campaigns.syncCrm();
  const won = await repos.sales.outcomes.list({ leadId: replier.leadId, kind: "converted" });
  check("a won deal is recorded as a sale", won.length === 1);
  await ctx.campaigns.syncCrm();
  check("only once", (await repos.sales.outcomes.list({ leadId: replier.leadId, kind: "converted" })).length === 1);
  check("and credited to the version", (await ctx.campaigns.results(campaign.id))!.variants.find((v) => v.key === replier.variantKey)!.won === 1);

  section("A second campaign");
  const second = await ctx.campaigns.create({ audience: { size: 10, minScore: 50 }, createdBy: "owner" });
  const secondJobs = (await repos.sales.jobs.list({ kind: "draft_campaign_email" })).filter((j) => (j.payload as { campaignId: string }).campaignId === second.campaign?.id);
  const secondLeads = secondJobs.map((j) => (j.payload as { leadId: string }).leadId).sort();
  check("never emails someone already in a campaign", secondLeads.join(",") === "lead-7,lead-8", secondLeads.join(","));
  check("and says when fewer could be reached than asked", (second.campaign?.note ?? "").startsWith("Only 2 of the 10"));

  section("Cancelling");
  await ctx.campaigns.setStatus(second.campaign!.id, "cancelled", "owner");
  await work();
  check("a cancelled campaign writes nothing more", (await repos.sales.campaigns.listMessages(second.campaign!.id)).length === 0);

  finish();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
