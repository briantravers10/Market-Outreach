/**
 * Phase 4 test suite: email and text replies with manual approval.
 *
 *   npm run test-sales-comms
 *
 * Google, Microsoft and Twilio are replaced by a scripted transport, so this
 * proves the requests we make and what we do with every answer:
 *   - OAuth asks for offline access; tokens are stored encrypted, refreshed
 *     when stale, and a revoked connection is recorded, not retried forever
 *   - only sales conversations are read in from a mailbox; the rest is skipped
 *     and never stored; nothing is imported twice
 *   - a reply goes out from the mailbox the customer wrote to, in the same
 *     thread, and only after approval of exactly those words
 *   - sending re-checks the opt-out list, demands acknowledgement of warnings,
 *     and refuses rather than falling back to another sender
 *   - Twilio webhooks are signature-checked and idempotent
 */
import {
  MailboxOAuth,
  RecordingEmailProvider,
  RecordingSmsProvider,
  connectMailbox,
  createSalesContext,
  disconnectMailbox,
  mailboxConfigFromEnv,
  parseAddress,
  pollMailbox,
  queueMailboxPolls,
  recordTwilioInbound,
  stripQuotedEmail,
  twilioSignature,
  verifyTwilioSignature,
  type Lead,
  type SalesHttpTransport,
} from "@market-outreach/core";
import { FakeLlm, check, finish, freshRepositories, gatewayWith, section } from "./lib/salesTestKit";

interface Call {
  url: URL;
  method: string;
  body: string;
  headers: Record<string, string>;
}
type Route = (call: Call) => { status?: number; body: unknown } | null;

function scripted(routes: Route[]): SalesHttpTransport & { calls: Call[] } {
  const calls: Call[] = [];
  const transport = (async (raw: string, init?: { method?: string; body?: string; headers?: Record<string, string> }) => {
    const call: Call = { url: new URL(raw), method: init?.method ?? "GET", body: init?.body ?? "", headers: init?.headers ?? {} };
    calls.push(call);
    for (const route of routes) {
      const hit = route(call);
      if (hit) {
        const status = hit.status ?? 200;
        return { ok: status < 400, status, text: async () => (hit.body === "" ? "" : JSON.stringify(hit.body)) };
      }
    }
    return { ok: false, status: 404, text: async () => JSON.stringify({ error: `unrouted ${call.method} ${call.url.pathname}` }) };
  }) as unknown as SalesHttpTransport & { calls: Call[] };
  transport.calls = calls;
  return transport;
}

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

const b64url = (text: string) => Buffer.from(text, "utf8").toString("base64url");

function gmailMessage(id: string, from: string, subject: string, body: string, extra: { threadId?: string; messageId?: string; internalDate?: number } = {}) {
  return {
    id,
    threadId: extra.threadId ?? `t-${id}`,
    internalDate: String(extra.internalDate ?? Date.parse("2026-12-02T10:00:00Z")),
    payload: {
      mimeType: "multipart/alternative",
      headers: [
        { name: "From", value: from },
        { name: "To", value: "alex@trellis.test" },
        { name: "Subject", value: subject },
        { name: "Message-ID", value: extra.messageId ?? `<${id}@mail.test>` },
      ],
      parts: [
        { mimeType: "text/plain", body: { data: b64url(body) } },
        { mimeType: "text/html", body: { data: b64url(`<p>${body}</p>`) } },
      ],
    },
  };
}

const ENV = {
  GOOGLE_CLIENT_ID: "google-client",
  GOOGLE_CLIENT_SECRET: "google-secret",
  MICROSOFT_CLIENT_ID: "ms-client",
  MICROSOFT_CLIENT_SECRET: "ms-secret",
  SALES_TOKEN_ENCRYPTION_KEY: "a".repeat(64),
};

const analysis = {
  intent: "question",
  sentiment: "positive",
  interest_level: "high",
  objections: [],
  buying_signals: ["asked how to start"],
  questions: ["How do we start?"],
  opt_out_requested: false,
  opt_out_quote: "",
  should_reply: true,
  reason_no_reply: "",
  search_query: "how to get started",
  categories: ["closing"],
  injection_attempt_noted: false,
};

async function main() {
  section("Parsing");
  check("a named address is split", parseAddress('"Sam Lee" <Sam@FadeFactory.com>').email === "sam@fadefactory.com" && parseAddress('"Sam Lee" <Sam@FadeFactory.com>').name === "Sam Lee");
  check("quoted history is dropped", stripQuotedEmail("Sounds good, call me.\n\nOn Mon, Nov 30, 2026 at 9:00 AM Alex <alex@trellis.test> wrote:\n> Hi Sam") === "Sounds good, call me.");
  check("Outlook-style history is dropped", stripQuotedEmail("Yes.\n\n________________________________\nFrom: Alex\nSent: Monday") === "Yes.");

  section("OAuth configuration");
  check("missing Google keys are named", mailboxConfigFromEnv("gmail", {}).missing.join(",") === "GOOGLE_CLIENT_ID,GOOGLE_CLIENT_SECRET");
  const gOauth = new MailboxOAuth("gmail", mailboxConfigFromEnv("gmail", ENV).config!);
  const gUrl = new URL(gOauth.authorizeUrl("https://app.test/cb", "STATE"));
  check("Google asks for offline access with consent", gUrl.searchParams.get("access_type") === "offline" && gUrl.searchParams.get("prompt") === "consent");
  check("Google asks only to read and send mail", (gUrl.searchParams.get("scope") ?? "").includes("gmail.readonly") && (gUrl.searchParams.get("scope") ?? "").includes("gmail.send") && !(gUrl.searchParams.get("scope") ?? "").includes("mail.google.com/"));
  check("state is passed through", gUrl.searchParams.get("state") === "STATE");
  const mUrl = new URL(new MailboxOAuth("outlook", mailboxConfigFromEnv("outlook", ENV).config!).authorizeUrl("https://app.test/cb", "S"));
  check("Microsoft asks for offline_access, Mail.Read and Mail.Send", ["offline_access", "Mail.Read", "Mail.Send"].every((s) => (mUrl.searchParams.get("scope") ?? "").includes(s)));

  // ---------------------------------------------------------------------------
  const repos = freshRepositories();
  const t0 = "2026-11-01T00:00:00.000Z";
  await repos.campaigns.create({ id: "c1", name: "T", city: "Austin", industry: "barbers", status: "complete", batchSize: 0, priority: 3, targetLeadCount: 0, filters: [], sourceCommand: null, createdAt: t0, updatedAt: t0, startedAt: t0, completedAt: t0 });
  await repos.jobs.create({ id: "j1", campaignId: "c1", city: "Austin", industry: "barbers", batchId: "b1", status: "complete", payload: {}, attempts: 1, error: null, createdAt: t0, updatedAt: t0 });
  await repos.leads.upsert(stubLead());
  await repos.leads.upsert(stubLead({ id: "lead-2", businessName: "Glow Nails", industry: "nail salons", email: "hi@glownails.com", phone: "(512) 555-0202" }));

  let clock = new Date("2026-12-02T12:00:00Z");
  const now = () => clock;
  let refreshCount = 0;
  let refreshFails = false;
  let inbox: unknown[] = [];
  const sentRaw: Array<{ raw: string; threadId?: string }> = [];
  const http = scripted([
    (c) => (c.url.hostname === "oauth2.googleapis.com" && c.body.includes("grant_type=authorization_code") ? { body: { access_token: "g-access-1", refresh_token: "g-refresh-1", expires_in: 3600, scope: "gmail" } } : null),
    (c) => {
      if (c.url.hostname !== "oauth2.googleapis.com" || !c.body.includes("grant_type=refresh_token")) return null;
      refreshCount++;
      return refreshFails ? { status: 400, body: { error: "invalid_grant", error_description: "Token has been expired or revoked." } } : { body: { access_token: `g-access-r${refreshCount}`, expires_in: 3600 } };
    },
    (c) => (c.url.pathname.endsWith("/users/me/profile") ? { body: { emailAddress: "Alex@Trellis.test" } } : null),
    (c) => (c.url.pathname.endsWith("/users/me/messages") && c.method === "GET" ? { body: { messages: (inbox as Array<{ id: string }>).map((m) => ({ id: m.id })) } } : null),
    (c) => {
      const m = /\/users\/me\/messages\/([^/]+)$/.exec(c.url.pathname);
      if (!m || c.method !== "GET") return null;
      const found = (inbox as Array<{ id: string }>).find((x) => x.id === m[1]);
      return found ? { body: found } : null;
    },
    (c) => {
      if (!c.url.pathname.endsWith("/users/me/messages/send")) return null;
      const parsed = JSON.parse(c.body) as { raw: string; threadId?: string };
      sentRaw.push(parsed);
      return { body: { id: `sent-${sentRaw.length}`, threadId: parsed.threadId ?? "new-thread" } };
    },
    // Microsoft
    (c) => (c.url.hostname === "login.microsoftonline.com" ? { body: { access_token: "m-access", refresh_token: "m-refresh", expires_in: 3600 } } : null),
    (c) => (c.url.hostname === "graph.microsoft.com" && c.url.pathname === "/v1.0/me" ? { body: { mail: "alex@trellis-outlook.test", displayName: "Alex" } } : null),
    (c) =>
      c.url.hostname === "graph.microsoft.com" && c.url.pathname.endsWith("/mailFolders/inbox/messages")
        ? {
            body: {
              value: [
                {
                  id: "AAMk-1",
                  conversationId: "conv-1",
                  internetMessageId: "<o1@glownails.com>",
                  subject: "Re: Bookings",
                  from: { emailAddress: { address: "hi@glownails.com", name: "Jo" } },
                  toRecipients: [{ emailAddress: { address: "alex@trellis-outlook.test" } }],
                  receivedDateTime: "2026-12-02T11:00:00Z",
                  body: { contentType: "text", content: "What does it cost?" },
                },
              ],
            },
          }
        : null,
    (c) => (c.url.hostname === "graph.microsoft.com" && c.url.pathname.endsWith("/reply") ? { status: 202, body: "" } : null),
  ]);

  let composeBody = "Great question, Sam — I can walk you through setup on a quick call. Does that work?";
  const llm = new FakeLlm((request) =>
    request.purpose === "analyze_message"
      ? analysis
      : { subject: "Re", body: composeBody, technique_ids: [], fact_ids: [], claims: [], explanation: "Answered and offered a call.", next_action: "book_demo", next_action_detail: "" }
  );
  const gateway = await gatewayWith(repos, { llm, capDollars: 20 });
  const resend = new RecordingEmailProvider();
  const twilio = new RecordingSmsProvider();
  const ctx = await createSalesContext({ repos, env: ENV, gateway, fileStore: null, http, now, email: resend, sms: twilio });
  const technique = (
    await ctx.kb.createManual({ name: "Assume the next step", category: "closing", explanation: "Offer one concrete next step.", recommendedResponse: "Want me to set it up for you?" }, "owner")
  ).technique;

  section("Connecting Gmail");
  const account = await connectMailbox({ repos, box: ctx.box, env: ENV, http, now, queue: ctx.queue }, "gmail", "CODE", "https://app.test/cb");
  check("the mailbox address is recorded (lower-cased)", account.accountEmail === "alex@trellis.test");
  check("tokens are stored encrypted, never in plain text", Boolean(account.encryptedRefreshToken) && !JSON.stringify(account).includes("g-refresh-1") && !JSON.stringify(account).includes("g-access-1"));
  check("and decrypt to what Google issued", ctx.box!.decrypt(account.encryptedRefreshToken!) === "g-refresh-1");
  check("the first poll looks back three days", account.syncCursor === "2026-11-29T12:00:00.000Z");
  check("a poll is queued straight away", (await repos.sales.jobs.list({ kind: "poll_mailbox" })).length === 1);

  section("Reading replies — only sales conversations");
  inbox = [
    gmailMessage("m1", '"Sam" <owner@fadefactory.com>', "Re: Quick question", "How do we start?\n\nOn Mon, Nov 30, 2026 Alex wrote:\n> earlier", { messageId: "<m1@fadefactory.com>", threadId: "thread-A" }),
    gmailMessage("m2", "Deals <deals@randomshop.com>", "50% off everything", "Big sale"),
    gmailMessage("m3", "Alex <alex@trellis.test>", "note to self", "remember milk"),
    gmailMessage("m4", "no-reply@calendar.test", "Invitation", "You have been invited"),
  ];
  const poll1 = await pollMailbox({ repos, box: ctx.box, env: ENV, http, now, queue: ctx.queue, comms: ctx.comms }, account.id);
  check("the lead's reply is read in", poll1.imported === 1, poll1.message);
  check("newsletters, own mail and automated mail are skipped", poll1.skipped === 3);
  const inboundRows = await repos.communications.list({ direction: "inbound" });
  check("nothing unrelated was stored", inboundRows.length === 1 && !inboundRows.some((c) => c.body.includes("Big sale") || c.body.includes("milk")));
  const inbound = inboundRows[0];
  check("the quoted history is stripped from the body", inbound.body === "How do we start?");
  check("it is matched to the lead", inbound.leadId === "lead-1" && inbound.businessName === "Fade Factory");
  const meta = await repos.sales.messageMeta.get(inbound.id);
  check("thread, mailbox and Message-ID are kept", meta?.externalThreadId === "thread-A" && meta.mailboxAccountId === account.id && meta.rfcMessageId === "<m1@fadefactory.com>" && meta.threadKey === `gmail:${account.id}:thread-A`);
  check("a draft is queued for it", (await repos.sales.jobs.list({ kind: "generate_draft" })).length === 1);
  const poll2 = await pollMailbox({ repos, box: ctx.box, env: ENV, http, now, queue: ctx.queue, comms: ctx.comms }, account.id);
  check("polling again imports nothing twice", poll2.imported === 0 && (await repos.communications.list({ direction: "inbound" })).length === 1);
  check("the cursor moved to the newest message", (await repos.sales.integrations.get(account.id))?.syncCursor === "2026-12-02T10:00:00.000Z");
  check("queueing polls does not stack them", (await queueMailboxPolls(repos, ctx.queue)) <= 1 && (await queueMailboxPolls(repos, ctx.queue)) === 0);

  section("Token refresh");
  clock = new Date("2026-12-02T14:00:00Z"); // access token issued at 12:00 expired at 13:00
  await pollMailbox({ repos, box: ctx.box, env: ENV, http, now, queue: ctx.queue, comms: ctx.comms }, account.id);
  const refreshed = await repos.sales.integrations.get(account.id);
  check("a stale token is refreshed", refreshCount === 1 && ctx.box!.decrypt(refreshed!.encryptedAccessToken!) === "g-access-r1");
  check("the refresh token is kept when Google sends none", ctx.box!.decrypt(refreshed!.encryptedRefreshToken!) === "g-refresh-1");
  const listCall = [...http.calls].reverse().find((c) => c.url.pathname.endsWith("/users/me/messages") && c.method === "GET");
  check("requests use the new token", listCall?.headers.authorization === "Bearer g-access-r1");
  check("the inbox query excludes our own mail", (listCall?.url.searchParams.get("q") ?? "").includes("-from:me"));

  section("Drafting the reply");
  const run = await ctx.queue.runDue({ workerId: "t", handlers: ctx.handlers, limit: 10 });
  check("the queued draft job ran", run.succeeded >= 1, JSON.stringify(run.details));
  let draft = (await repos.sales.drafts.list({ status: "pending" }))[0];
  check("a draft waits for approval", Boolean(draft) && draft.status === "pending");
  check("tied to the mailbox and thread", draft.mailboxAccountId === account.id && draft.threadKey === `gmail:${account.id}:thread-A`);
  check("nothing has been sent", sentRaw.length === 0 && resend.sent.length === 0);
  // Simulate the agent having used a technique, and a grounding warning.
  draft = await repos.sales.drafts.update({ ...draft, techniquesUsed: [{ id: technique.id, name: technique.name, category: technique.category, sourceLabel: null, sourceUrl: null }], warnings: ["Mentions “Tuesday at 10am”, which nobody offered."] });

  section("Approval gate");
  const noAck = await ctx.approvals.approveAndSend(draft.id, { by: "owner" });
  check("warnings must be acknowledged first", !noAck.ok && noAck.message.includes("warnings") && sentRaw.length === 0);
  check("refusing leaves it unapproved", (await repos.communications.getById(draft.communicationId!))?.approvedAt === null);

  const saved = await ctx.approvals.saveEdits(draft.id, { by: "owner", body: "Hi Sam — happy to set it up with you. Want a 15-minute call this week?" });
  check("saving edits keeps it in the inbox", saved.ok && saved.draft?.status === "pending");
  check("and updates the message waiting for approval", (await repos.communications.getById(draft.communicationId!))?.body.startsWith("Hi Sam — happy") === true);
  check("without sending", sentRaw.length === 0);

  const sent = await ctx.approvals.approveAndSend(draft.id, { by: "owner@trellis", acknowledged: true, body: "Hi Sam — happy to set it up with you. Want a 15-minute call this week? I'll send a link." });
  check("approve & send succeeds", sent.ok, sent.message);
  check("it went through Gmail, not the fallback", sentRaw.length === 1 && resend.sent.length === 0);
  const mime = Buffer.from(sentRaw[0].raw, "base64url").toString("utf8");
  check("in the customer's thread", sentRaw[0].threadId === "thread-A");
  check("replying to their message", mime.includes("In-Reply-To: <m1@fadefactory.com>") && mime.includes("References: <m1@fadefactory.com>"));
  check("from the mailbox they wrote to", /^From: alex@trellis\.test/m.test(mime));
  check("to them", /^To: owner@fadefactory\.com/m.test(mime));
  check("with a Re: subject", /^Subject: Re: Quick question/m.test(mime));
  check("carrying exactly the edited words", Buffer.from(mime.split("\r\n\r\n")[1].replace(/\r\n/g, ""), "base64").toString("utf8").endsWith("I'll send a link."));
  const comm = await repos.communications.getById(draft.communicationId!);
  check("the Communications Centre shows it sent and who approved it", comm?.status === "sent" && comm.approvedBy === "owner@trellis");
  check("the draft is marked sent", (await repos.sales.drafts.get(draft.id))?.status === "sent");
  const t = await repos.sales.techniques.get(technique.id);
  check("the technique is credited with an approval and an edit", t?.timesApproved === 1 && t.timesEdited === 1);
  const outMeta = await repos.sales.messageMeta.get(draft.communicationId!);
  check("the sent message joins the thread", outMeta?.threadKey === `gmail:${account.id}:thread-A` && outMeta.externalId === "sent-1" && Boolean(outMeta.rfcMessageId));
  const resend2 = await ctx.approvals.approveAndSend(draft.id, { by: "owner", acknowledged: true });
  check("sending twice does not send twice", resend2.ok && sentRaw.length === 1);

  section("Next reply in the same thread");
  clock = new Date("2026-12-02T15:00:00Z");
  inbox = [gmailMessage("m5", "Unknown Person <someone@else.test>", "Re: Quick question", "Sam forwarded me this — how much is it?", { threadId: "thread-A", internalDate: Date.parse("2026-12-02T14:30:00Z") })];
  const poll3 = await pollMailbox({ repos, box: ctx.box, env: ENV, http, now, queue: ctx.queue, comms: ctx.comms }, account.id);
  check("a new person in a known thread is read in", poll3.imported === 1, poll3.message);

  section("Opt-out at the moment of sending");
  await ctx.queue.runDue({ workerId: "t", handlers: ctx.handlers, limit: 10 });
  const d2 = (await repos.sales.drafts.list({ status: "pending" })).find((d) => d.recipient === "someone@else.test")!;
  check("a draft was made for them", Boolean(d2));
  await ctx.drafts.recordOptOut({ channel: "email", address: "someone@else.test", lead: null, reason: "Asked on the phone", sourceCommunicationId: null, createdBy: "owner" });
  const d2fresh = (await repos.sales.drafts.get(d2.id))!;
  check("opting out cancels the waiting draft", d2fresh.status === "rejected");
  // Even if something slipped through (e.g. the draft were re-opened), send re-checks:
  await repos.sales.drafts.update({ ...d2fresh, status: "pending" });
  const blocked = await ctx.approvals.approveAndSend(d2.id, { by: "owner", acknowledged: true });
  check("send refuses a contact on the do-not-contact list", !blocked.ok && blocked.message.includes("do-not-contact") && sentRaw.length === 1);

  section("Mailbox disconnected — no silent fallback");
  inbox = [gmailMessage("m6", "owner@fadefactory.com", "Re: Quick question", "Actually, can you do Thursday?", { threadId: "thread-A", internalDate: Date.parse("2026-12-02T15:30:00Z") })];
  clock = new Date("2026-12-02T16:00:00Z");
  await pollMailbox({ repos, box: ctx.box, env: ENV, http, now, queue: ctx.queue, comms: ctx.comms }, account.id);
  await ctx.queue.runDue({ workerId: "t", handlers: ctx.handlers, limit: 10 });
  const d3 = (await repos.sales.drafts.list({ status: "pending" })).find((d) => d.recipient === "owner@fadefactory.com")!;
  check("the follow-up was drafted", Boolean(d3));
  await disconnectMailbox(repos, account.id, now);
  check("disconnecting deletes the tokens", (await repos.sales.integrations.get(account.id))?.encryptedRefreshToken === null);
  const noMailbox = await ctx.approvals.approveAndSend(d3.id, { by: "owner", acknowledged: true });
  check("sending refuses and names the mailbox", !noMailbox.ok && noMailbox.message.includes("alex@trellis.test"));
  check("nothing went out through Gmail or Resend", sentRaw.length === 1 && resend.sent.length === 0);
  check("the message stays unapproved", (await repos.communications.getById(d3.communicationId!))?.approvedAt === null);

  section("Reject and feedback");
  const rejected = await ctx.approvals.reject(d3.id, { by: "owner", reason: "I'll call them instead" });
  check("reject marks the draft", rejected.ok && rejected.draft?.status === "rejected");
  check("and cancels its message", (await repos.communications.getById(d3.communicationId!))?.status === "cancelled");
  const rated = await ctx.approvals.feedback(d3.id, { rating: "negative", note: "too pushy" });
  check("feedback is stored", rated.ok && rated.draft?.feedback === "negative" && rated.draft.feedbackNote === "too pushy");
  const cannot = await ctx.approvals.approveAndSend(d3.id, { by: "owner", acknowledged: true });
  check("a rejected draft cannot be sent", !cannot.ok);

  section("Revoked access");
  const again = await connectMailbox({ repos, box: ctx.box, env: ENV, http, now, queue: ctx.queue }, "gmail", "CODE", "https://app.test/cb");
  check("reconnecting reuses the same account", again.id === account.id && again.status === "connected");
  refreshFails = true;
  clock = new Date("2026-12-02T19:00:00Z");
  const revoked = await pollMailbox({ repos, box: ctx.box, env: ENV, http, now, queue: ctx.queue, comms: ctx.comms }, account.id);
  check("a revoked token is reported, not thrown", revoked.message.includes("Reconnect"));
  check("and the account is marked as needing attention", (await repos.sales.integrations.get(account.id))?.status === "error");

  section("Outlook");
  const outlook = await connectMailbox({ repos, box: ctx.box, env: ENV, http, now, queue: ctx.queue }, "outlook", "CODE", "https://app.test/cb");
  check("an Outlook mailbox connects", outlook.accountEmail === "alex@trellis-outlook.test" && outlook.provider === "outlook");
  const op = await pollMailbox({ repos, box: ctx.box, env: ENV, http, now, queue: ctx.queue, comms: ctx.comms }, outlook.id);
  check("its replies are read in", op.imported === 1, op.message);
  await ctx.queue.runDue({ workerId: "t", handlers: ctx.handlers, limit: 10 });
  const od = (await repos.sales.drafts.list({ status: "pending" })).find((d) => d.recipient === "hi@glownails.com")!;
  check("and drafted", Boolean(od) && od.mailboxAccountId === outlook.id);
  const os = await ctx.approvals.approveAndSend(od.id, { by: "owner", acknowledged: true });
  const replyCall = http.calls.find((c) => c.url.pathname.endsWith("/messages/AAMk-1/reply"));
  check("sent with Outlook's reply endpoint (keeps the thread)", os.ok && Boolean(replyCall), os.message);
  check("carrying the approved words", (JSON.parse(replyCall?.body ?? "{}") as { comment?: string }).comment === od.body);

  section("Twilio");
  // The worked example in Twilio's "Validating requests" documentation.
  const docParams = { CallSid: "CA1234567890ABCDE", Caller: "+12349013030", Digits: "1234", From: "+12349013030", To: "+18005551212" };
  const docSig = twilioSignature("12345", "https://mycompany.com/myapp.php?foo=1&bar=2", docParams);
  check("signature matches Twilio's documented example", docSig === "0/KCTR6DLpKmkAf8muzZqo1nDgQ=", docSig);
  const params = { MessageSid: "SM1", From: "+15125550202", To: "+15125559999", Body: "How much is it?" };
  const url = "https://app.test/api/webhooks/twilio";
  const sig = twilioSignature("tok", url, params);
  check("a valid signature passes", verifyTwilioSignature("tok", url, params, sig));
  check("a tampered body fails", !verifyTwilioSignature("tok", url, { ...params, Body: "STOP" }, sig));
  check("a missing signature fails", !verifyTwilioSignature("tok", url, params, null));
  const tw = await recordTwilioInbound({ repos, comms: ctx.comms, queue: ctx.queue, now }, params);
  check("a text is stored", tw.stored);
  check("matched to the lead by phone", (await repos.communications.getById(tw.communicationId!))?.leadId === "lead-2");
  const twAgain = await recordTwilioInbound({ repos, comms: ctx.comms, queue: ctx.queue, now }, params);
  check("Twilio's retry is not stored twice", !twAgain.stored);
  await ctx.queue.runDue({ workerId: "t", handlers: ctx.handlers, limit: 10 });
  composeBody = "Hi! Happy to share pricing on a quick call.";
  const sd = (await repos.sales.drafts.list({ status: "pending" })).find((d) => d.channel === "sms")!;
  check("a text reply is drafted", Boolean(sd) && sd.recipient === "+15125550202");
  check("not sent before approval", twilio.sent.length === 0);
  const ss = await ctx.approvals.approveAndSend(sd.id, { by: "owner", acknowledged: true });
  check("approved text goes through Twilio", ss.ok && twilio.sent.length === 1 && twilio.sent[0].to === "+15125550202");

  const stop = await recordTwilioInbound({ repos, comms: ctx.comms, queue: ctx.queue, now }, { MessageSid: "SM2", From: "+15125550202", Body: "STOP" });
  await ctx.queue.runDue({ workerId: "t", handlers: ctx.handlers, limit: 10 });
  check("STOP by text is recorded as an opt-out", stop.stored && Boolean(await repos.sales.optOuts.find("sms", "+15125550202")));
  check("covering their email too", Boolean(await repos.sales.optOuts.find("email", "hi@glownails.com")));

  finish();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
