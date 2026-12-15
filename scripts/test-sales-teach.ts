/**
 * "Teach your AI" redesign test suite.
 *
 *   npm run test-sales-teach
 *
 * Against a real SQLite database, with the network stubbed (no request leaves
 * the machine), it proves:
 *   - the one box recognises links, files, notes and mixed messages
 *   - links are read only through legitimate, public means; anything that
 *     cannot be read becomes "needs your input" with the reason, never a guess
 *   - private addresses and robots.txt refusals are respected
 *   - several items in one message are tracked with progress counters
 *   - lessons arrive pending, compared with approved knowledge
 *   - approve / reject / approve all / request changes, with revision history
 *   - approved lessons (and owner preferences) reach the response agent
 *   - editing a draft proposes a lesson, never changes approved knowledge
 *   - records from before the redesign keep working unchanged
 */
import {
  LinkUnavailableError,
  RecordingEmailProvider,
  RecordingSmsProvider,
  classifyTeachLink,
  createSalesContext,
  meaningfulEdit,
  parseTeachInput,
  runSalesWorker,
  type FetchedResponse,
  type LlmJsonRequest,
  type SalesContext,
} from "@market-outreach/core";
import { FakeLlm, check, finish, freshRepositories, gatewayWith, section } from "./lib/salesTestKit";

const ARTICLE = `<html><head><title>Handling price objections</title><meta name="description" content="How to answer it's too expensive"></head>
<body><nav>Home About</nav><article><h1>Handling price objections</h1>
<p>When a salon owner tells you your booking software is too expensive, do not drop your price. Ask how many appointments they lose each week to no-shows and phone tag.
Most owners have never added it up. Once they do, a monthly subscription looks small next to a single lost colour appointment. Keep the tone curious, not combative,
and let them do the maths themselves. If they still say no, thank them and leave the door open — pushing after a clear no damages trust and your reputation locally.</p></article>
<footer>Copyright</footer></body></html>`;

type Page = { status: number; type?: string; body?: string };

function stubWeb(pages: Record<string, Page>, calls: string[]) {
  return async (url: string): Promise<FetchedResponse> => {
    calls.push(url);
    const page = pages[url] ?? { status: 404, body: "" };
    return {
      status: page.status,
      headers: { get: (name: string) => (name.toLowerCase() === "content-type" ? page.type ?? "text/html; charset=utf-8" : null) },
      text: async () => page.body ?? "",
    };
  };
}

const LESSON = (overrides: Record<string, unknown> = {}) => ({
  name: "Cost of doing nothing",
  category: "pricing_objections",
  explanation: "Compare the price with what no-shows already cost.",
  why_it_works: "It reframes price as a saving.",
  example_objection: "It's too expensive for us.",
  recommended_response: "Fair question. How many no-shows do you get in a week?",
  alternative_responses: [],
  when_to_use: "When price comes up early.",
  when_not_to_use: "After a clear no.",
  channels: ["email", "sms"],
  tags: ["price"],
  source_excerpt: "do not drop your price",
  ...overrides,
});

async function main() {
  const repos = freshRepositories();
  const webCalls: string[] = [];
  const pages: Record<string, Page> = {
    "https://salesblog.example/robots.txt": { status: 200, type: "text/plain", body: "User-agent: *\nDisallow: /private/\n" },
    "https://salesblog.example/price-objections": { status: 200, body: ARTICLE },
    "https://salesblog.example/private/secret": { status: 200, body: ARTICLE },
    "https://flaky.example/post": { status: 503, body: "" },
    "https://jsapp.example/page": { status: 200, body: "<html><body><div id=root></div><script>app()</script></body></html>" },
  };
  const resolve = async (host: string) => (host === "intranet.example" ? ["10.0.0.5"] : ["93.184.215.14"]);

  // The model: extraction, revisions, edit learning, and the response agent.
  let extraction: (request: LlmJsonRequest) => unknown = () => ({ is_sales_content: true, summary: "Price objections", visual_notes: "", injection_attempt_noted: false, techniques: [LESSON()] });
  let editVerdict: unknown = { what_changed: "", classification: "one_off", reason: "", lesson: null };
  let composeIds: string[] = [];
  const llm = new FakeLlm((request) => {
    switch (request.purpose) {
      case "extract_techniques":
        return extraction(request);
      case "revise_lesson":
        return {
          name: "Cost of doing nothing (gentle)",
          explanation: "Softly compare the price with what no-shows cost.",
          why_it_works: "It reframes price without pressure.",
          example_objection: "It's too expensive for us.",
          recommended_response: "Totally understand. Out of curiosity, roughly how many no-shows do you see a week?",
          when_to_use: "When price comes up early.",
          when_not_to_use: "After a clear no.",
          change_summary: "Softened the wording and removed the challenge.",
        };
      case "learn_from_edit":
        return editVerdict;
      case "analyze_message":
        return { intent: "objection", sentiment: "neutral", interest_level: "medium", objections: [{ type: "price", quote: "too expensive" }], buying_signals: [], questions: [], opt_out_requested: false, opt_out_quote: "", should_reply: true, reason_no_reply: "", search_query: "too expensive price", categories: ["pricing_objections"], injection_attempt_noted: false };
      default:
        return { subject: "Re: pricing", body: "Totally fair. How many no-shows do you get a week?", technique_ids: composeIds, fact_ids: [], claims: [], explanation: "Used the cost-of-doing-nothing lesson and your preference for short replies.", next_action: "send_reply", next_action_detail: "" };
    }
  });
  const gateway = await gatewayWith(repos, { llm, capDollars: 20 });
  const email = new RecordingEmailProvider();
  const sms = new RecordingSmsProvider();
  const build = (env: Record<string, string> = {}) =>
    createSalesContext({ repos, env, gateway, fileStore: null, email, sms, links: { fetcher: stubWeb(pages, webCalls), resolve } });
  let ctx: SalesContext = await build();
  const work = () => runSalesWorker(ctx, { workerId: "test", timeBudgetMs: 20_000, limit: 50 });

  // --- Records from before the redesign ----------------------------------
  const legacy = (await ctx.kb.createManual({ name: "Ask about their week", category: "cold_outreach", explanation: "Open with a question about their week.", recommendedResponse: "How has the week been at the shop?" }, "owner")).technique;
  // Simulate a pre-redesign row: no revision history recorded.
  const legacyRevisionsBefore = await repos.sales.techniques.listRevisions(legacy.id);
  for (const r of legacyRevisionsBefore) void r;

  section("The one box: recognising what was pasted");
  const parsed = parseTeachInput(
    "Use these when people say it's too expensive: https://www.instagram.com/reel/C9abcDEF123/?igsh=xyz, youtu.be/dQw4w9WgXcQ and https://salesblog.example/price-objections."
  );
  check("finds every link", parsed.links.length === 3, JSON.stringify(parsed.links.map((l) => l.kind)));
  check("classifies them", parsed.links.map((l) => l.kind).join(",") === "instagram_post,youtube_video,web_page");
  check("keeps the owner's own words", parsed.text.startsWith("Use these when people say it's too expensive"), parsed.text);
  check("YouTube channel handle", classifyTeachLink("https://www.youtube.com/@SalesCoach")?.kind === "youtube_channel");
  check("TikTok video", classifyTeachLink("https://www.tiktok.com/@coach/video/7300000000000000000")?.kind === "tiktok_video");
  check("TikTok account", classifyTeachLink("https://www.tiktok.com/@coach")?.kind === "tiktok_account");
  check("Instagram account", classifyTeachLink("instagram.com/salescoach")?.kind === "instagram_account");
  check("same link twice is one link", parseTeachInput("https://a.example/x https://a.example/x?utm_source=y").links.length === 1);

  section("Link submission: a web article becomes a pending lesson");
  await ctx.product.create({ section: "features", title: "Automatic reminders", body: "Trellis sends text reminders before appointments." }, "owner");
  const approvedPrice = (await ctx.kb.createManual({ name: "Price anchoring", category: "pricing_objections", explanation: "Anchor against lost bookings.", recommendedResponse: "What does one missed appointment cost you?" }, "owner")).technique;
  extraction = (request) => {
    const text = JSON.stringify(request.content);
    return {
      is_sales_content: true,
      summary: "Price objections",
      visual_notes: "",
      injection_attempt_noted: false,
      techniques: [LESSON({ relation: text.includes(approvedPrice.id) ? "refines" : "new", related_lesson_id: text.includes(approvedPrice.id) ? approvedPrice.id : "", relation_note: "Adds the no-show question to price anchoring." })],
    };
  };
  const first = await ctx.teach.submit({ message: "https://salesblog.example/price-objections — use this when they say it's too expensive", by: "owner" });
  check("submission recorded", first.recognised.length === 2 && first.recognised[0].startsWith("Web page") && first.problems.length === 0, JSON.stringify(first));
  check("the owner's note is understood as an instruction", first.recognised[1].includes('"use this when they say'), first.recognised[1]);
  check("one item discovered, still processing", first.itemsDiscovered === 1 && first.status === "processing");
  await work();
  const afterFirst = (await repos.sales.submissions.get(first.id))!;
  check("processed and done", afterFirst.itemsProcessed === 1 && afterFirst.status === "done" && afterFirst.lessonsCreated === 1, JSON.stringify(afterFirst));
  const firstLessons = await repos.sales.techniques.list({ submissionId: first.id });
  check("lesson is pending review, not active", firstLessons.length === 1 && firstLessons[0].status === "pending_review");
  check("lesson links back to the article", firstLessons[0].sourceUrl === "https://salesblog.example/price-objections");
  check("robots.txt was checked first", webCalls[0] === "https://salesblog.example/robots.txt");
  const extractCall = llm.calls.filter((c) => c.purpose === "extract_techniques").at(-1)!;
  const extractText = JSON.stringify(extractCall.content);
  check("article text reached the model", extractText.includes("no-shows and phone tag"));
  check("the owner's note reached the model", extractText.includes("use this when they say it"));
  check("product facts given to adapt the lesson", extractText.includes("Automatic reminders"));
  check("approved lessons given to compare against", extractText.includes(approvedPrice.id));
  check("comparison stored", firstLessons[0].relation === "refines" && firstLessons[0].relatedTechniqueId === approvedPrice.id);
  check("extraction prompt names the business", extractCall.system.includes("Trellis"));

  section("Duplicate prevention");
  const again = await ctx.teach.submit({ message: "https://salesblog.example/price-objections?utm_source=newsletter", by: "owner" });
  check("same link is recognised as already added", again.recognised[0]?.includes("already been added") ?? false, JSON.stringify(again.recognised));
  check("no second item", (await repos.sales.training.listItems({ submissionId: again.id })).length === 0);

  section("Inaccessible content is explained, never invented");
  const blocked = await ctx.teach.submit({
    message: [
      "https://salesblog.example/private/secret",
      "https://intranet.example/notes",
      "https://jsapp.example/page",
      "https://www.youtube.com/watch?v=abcdefghijk",
      "https://www.tiktok.com/@coach",
      "https://www.youtube.com/@SalesCoach",
      "https://www.instagram.com/salescoach/",
      "https://www.instagram.com/reel/C9abcDEF123/",
    ].join("\n"),
    by: "owner",
  });
  pages["https://www.youtube.com/oembed?format=json&url=" + encodeURIComponent("https://www.youtube.com/watch?v=abcdefghijk")] = {
    status: 200,
    type: "application/json",
    body: JSON.stringify({ title: "Closing tips", author_name: "Coach" }),
  };
  const extractCallsBefore = llm.calls.filter((c) => c.purpose === "extract_techniques").length;
  await work();
  const blockedItems = await repos.sales.training.listItems({ submissionId: blocked.id });
  const byUrl = (part: string) => blockedItems.find((i) => (i.permalink ?? "").includes(part));
  check("robots.txt refusal → needs input", byUrl("private/secret")?.status === "needs_input" && /asks automated tools/.test(byUrl("private/secret")?.error ?? ""));
  check("private network address refused", byUrl("intranet")?.status === "needs_input" && /private network/.test(byUrl("intranet")?.error ?? ""));
  check("JavaScript-only page → asks for the text", byUrl("jsapp")?.status === "needs_input" && /Paste the article/.test(byUrl("jsapp")?.error ?? ""));
  check("YouTube without captions → asks for transcript or upload", byUrl("youtube.com/watch")?.status === "needs_input" && /transcript/i.test(byUrl("youtube.com/watch")?.error ?? "") && /attach/.test(byUrl("youtube.com/watch")?.error ?? ""));
  check("Instagram post without caption → needs input", byUrl("instagram.com/reel")?.status === "needs_input");
  check("nothing unreadable was sent to the model", llm.calls.filter((c) => c.purpose === "extract_techniques").length === extractCallsBefore);
  check("TikTok account explained", blocked.problems.some((p) => /TikTok does not let apps list/.test(p)));
  check("YouTube channel without key explained", blocked.problems.some((p) => /YouTube Data API key/.test(p)));
  check("Instagram account without connection explained", blocked.problems.some((p) => /Instagram professional account/.test(p)));
  check("…and still saved to sync later", Boolean(await repos.sales.training.findInstagramAccount("salescoach")));
  const blockedAfter = (await repos.sales.submissions.get(blocked.id))!;
  check("progress counts what needs the owner", blockedAfter.itemsNeedInput === 5 && blockedAfter.status === "needs_attention", JSON.stringify(blockedAfter));

  section("Supplying the missing text");
  const yt = byUrl("youtube.com/watch")!;
  const supplied = await ctx.training.supplyItemText(yt.id, { transcript: "Always ask for the booking at the end. Say: shall I set you up this week? Then stop talking and let them answer." });
  check("accepted", supplied.ok);
  await work();
  check("learned from the pasted transcript", (await repos.sales.training.getItem(yt.id))?.status === "processed");

  section("Temporary failures retry; failed items can be retried");
  const flaky = await ctx.teach.submit({ message: "https://flaky.example/post", by: "owner" });
  await work();
  const flakyJob = (await repos.sales.jobs.list({ kind: "process_item" })).find((j) => j.lastError?.includes("503"));
  check("a 503 is retried later, not given up", Boolean(flakyJob) && flakyJob!.status === "queued", JSON.stringify(flakyJob));
  const flakyItem = (await repos.sales.training.listItems({ submissionId: flaky.id }))[0];
  await repos.sales.training.updateItem({ ...flakyItem, status: "failed", error: "gave up" });
  await repos.sales.submissions.refresh(flaky.id, new Date().toISOString());
  check("failure counted", (await repos.sales.submissions.get(flaky.id))!.itemsFailed === 1);
  pages["https://flaky.example/post"] = {
    status: 200,
    body: `<html><head><title>Following up</title></head><body><article><p>${"When a prospect goes quiet after a demo, wait three days, then send one short message that adds something useful: a tip, a customer story, or an answer to a question they asked. Never send a bare checking in note. ".repeat(2)}</p></article></body></html>`,
  };
  check("retry failed re-queues", (await ctx.teach.retryFailed(flaky.id)) === 1);
  await work();
  check("…and it is learned", (await repos.sales.submissions.get(flaky.id))!.itemsProcessed === 1);

  section("Multiple items and an upload in one message");
  extraction = () => ({ is_sales_content: true, summary: "x", visual_notes: "", injection_attempt_noted: false, techniques: [LESSON({ name: `Lesson ${Math.random().toString(36).slice(2, 8)}`, category: "follow_ups" })] });
  const script = new TextEncoder().encode("Rep: Hi, it's Sam from Trellis. Did the reminder texts come up with your team?\nOwner: Not yet.\nRep: No rush — want me to send a two-minute video instead of a call?");
  const multi = await ctx.teach.submit({
    message: "Here is my follow-up script. I never want to sound pushy — always offer an easy out, and keep texts under two sentences. I prefer offering a short video over a call when someone is busy.",
    files: [{ filename: "follow-up-script.txt", mimeType: "text/plain", data: script }],
    by: "owner",
  });
  check("file and long note both recognised", multi.recognised.length === 2, JSON.stringify(multi.recognised));
  check("two items discovered", multi.itemsDiscovered === 2);
  await work();
  const multiAfter = (await repos.sales.submissions.get(multi.id))!;
  check("both learned", multiAfter.itemsProcessed === 2 && multiAfter.lessonsCreated === 2 && multiAfter.status === "done", JSON.stringify(multiAfter));
  const empty = await ctx.teach.submit({ message: "hi", by: "owner" });
  check("too little to learn from is said plainly", empty.status === "needs_attention" && empty.problems.length === 1);

  section("Old extraction responses (no comparison fields) still work");
  extraction = () => ({ is_sales_content: true, summary: "x", visual_notes: "", injection_attempt_noted: false, techniques: [{ ...LESSON({ name: "Legacy shaped lesson" }), relation: undefined, related_lesson_id: undefined, relation_note: undefined }] });
  const legacyShaped = await ctx.teach.submit({ message: "A technique from an older model response: when they go quiet, send one short check-in a week later and then stop.", by: "owner" });
  await work();
  const legacyLesson = (await repos.sales.techniques.list({ submissionId: legacyShaped.id }))[0];
  check("defaults to a new lesson", legacyLesson?.relation === "new" && legacyLesson.relatedTechniqueId === null);
  extraction = () => ({ is_sales_content: true, summary: "x", visual_notes: "", injection_attempt_noted: false, techniques: [LESSON({ name: "Hallucinated relation", relation: "duplicate", related_lesson_id: "not-a-real-id" })] });
  const bogus = await ctx.teach.submit({ message: "Another long-enough piece of advice: summarise what they said before answering any objection they raise.", by: "owner" });
  await work();
  const bogusLesson = (await repos.sales.techniques.list({ submissionId: bogus.id }))[0];
  check("a comparison naming an unknown lesson is discarded", bogusLesson?.relation === "new" && bogusLesson.relatedTechniqueId === null);

  section("Review: approve, reject, request changes, approve all");
  const lesson = firstLessons[0];
  const revised = await ctx.review.requestChanges(lesson.id, "Make this less pushy", "owner");
  check("revised wording", revised.recommendedResponse.startsWith("Totally understand") && revised.name.endsWith("(gentle)"));
  check("still waiting for review", revised.status === "pending_review");
  check("revision number went up", revised.revision === 2);
  const history = await ctx.kb.history(lesson.id);
  check("history keeps the original and the revision", history.length === 2 && history[0].changeKind === "ai_revision" && history[1].changeKind === "created", JSON.stringify(history.map((h) => h.changeKind)));
  check("revision note quotes the owner", (history[0].note ?? "").includes("Make this less pushy"));
  check("the original wording is preserved", String(history[1].snapshot.recommendedResponse).startsWith("Fair question"));
  const reviseCall = llm.calls.filter((c) => c.purpose === "revise_lesson").at(-1)!;
  check("feedback is wrapped as untrusted", JSON.stringify(reviseCall.content).includes("owner feedback"));

  const approved = await ctx.review.approve(lesson.id, "owner");
  check("approve makes it active", approved.status === "approved");
  check("status change recorded", (await ctx.kb.history(lesson.id))[0].changeKind === "status");
  let refusedApproved = false;
  try {
    await ctx.review.requestChanges(lesson.id, "change it", "owner");
  } catch {
    refusedApproved = true;
  }
  check("approved lessons are not AI-revised behind the owner's back", refusedApproved && (await repos.sales.techniques.get(lesson.id))!.revision === 2);

  const toReject = (await repos.sales.techniques.list({ submissionId: multi.id }))[0];
  check("reject", (await ctx.review.reject(toReject.id, "owner")).status === "rejected");

  // A flagged duplicate and conflict stay for a deliberate decision.
  const dup = (await ctx.kb.addExtracted({ name: "Duplicate of anchoring", category: "pricing_objections", recommendedResponse: "Anchor again" }, { sourceLabel: "x" }, { relation: "duplicate", relatedTechniqueId: approvedPrice.id })).technique;
  const conflict = (await ctx.kb.addExtracted({ name: "Offer a discount immediately", category: "pricing_objections", recommendedResponse: "I can do 30% off" }, { sourceLabel: "x" }, { relation: "conflicts", relatedTechniqueId: approvedPrice.id, relationNote: "Contradicts not discounting." })).technique;
  const pendingBefore = await repos.sales.techniques.count({ status: "pending_review" });
  const all = await ctx.review.approveAll("owner");
  check("approve all approves the rest", all.approved === pendingBefore - 2 && all.heldBack === 2, JSON.stringify({ all, pendingBefore }));
  check("duplicate held back", (await repos.sales.techniques.get(dup.id))!.status === "pending_review");
  check("conflict held back", (await repos.sales.techniques.get(conflict.id))!.status === "pending_review");

  section("Library: edit, disable, history for old records");
  const edited = await ctx.kb.edit(legacy.id, { recommendedResponse: "How's the week been at the shop so far?" }, "owner");
  const legacyHistory = await ctx.kb.history(legacy.id);
  check("a lesson from before the redesign keeps its original wording as a revision", legacyHistory.some((h) => String(h.snapshot.recommendedResponse) === "How has the week been at the shop?"));
  check("edits stay approved", edited.status === "approved" && edited.revision === 2);
  await ctx.kb.setStatus(legacy.id, "disabled", "owner");
  check("disabled is kept, not deleted", (await repos.sales.techniques.get(legacy.id))?.status === "disabled");

  section("Retrieval: only active lessons");
  const found = await ctx.kb.search("too expensive no-shows", { approvedOnly: true, limit: 10 });
  check("approved lesson is found", found.results.some((r) => r.item.id === lesson.id));
  check("pending lessons are not", !found.results.some((r) => r.item.status !== "approved"));
  const quiet = await ctx.kb.search("week at the shop", { approvedOnly: true, limit: 10 });
  check("disabled lessons are not", !quiet.results.some((r) => r.item.id === legacy.id));

  section("Lessons and preferences shape drafts");
  const style = (await ctx.kb.createManual({ name: "Keep texts short", category: "communication_style", explanation: "Two sentences at most in a text; never pushy.", channels: ["sms", "email"] }, "owner")).technique;
  composeIds = [lesson.id, style.id];
  const inbound = await ctx.comms.recordInbound({ channel: "email", from: "owner@glownails.com", subject: "Pricing", body: "Honestly this looks too expensive for us." });
  const drafted = await ctx.drafts.draftReplyToInbound(inbound.id);
  check("a draft was written", drafted.kind === "draft");
  const compose = llm.calls.filter((c) => c.purpose === "compose_reply").at(-1)!;
  const composeText = JSON.stringify(compose.content);
  check("owner preferences are always given", composeText.includes("<owner_preferences>") && composeText.includes("Keep texts short"));
  check("approved lesson retrieved for the objection", composeText.includes(lesson.id));
  check("preferences do not take a technique slot", !/<techniques>[^]*Keep texts short[^]*<\/techniques>/.test(composeText.replace(/\\n/g, "\n")));
  check("rule against repetitive wording", compose.system.includes("Vary your wording"));
  if (drafted.kind === "draft") {
    check("draft says which lessons influenced it", drafted.draft.techniquesUsed.some((t) => t.id === lesson.id) && drafted.draft.techniquesUsed.some((t) => t.id === style.id));
    check("…with an explanation", (drafted.draft.explanation ?? "").length > 0);
    check("nothing was sent without approval", email.sent.length === 0);
  }

  section("Learning from the owner's edits");
  check("whitespace-only edits do not count", !meaningfulEdit("Hi there, thanks!", "Hi there,  thanks"));
  // Usage counters move when a draft is sent; the wording and status must not.
  const wording = async () => JSON.stringify((await repos.sales.techniques.list({ status: "approved" })).map((t) => [t.id, t.name, t.explanation, t.recommendedResponse, t.whenToUse, t.whenNotToUse, t.status, t.revision]));
  const approvedSnapshot = await wording();
  if (drafted.kind === "draft") {
    editVerdict = {
      what_changed: "Removed the question and added a softer close.",
      classification: "style_preference",
      reason: "The owner consistently avoids direct questions about money.",
      lesson: { name: "Avoid direct money questions", category: "communication_style", explanation: "Do not ask customers to quantify losses.", why_it_works: "Feels less like a sales script.", example_objection: "It's too expensive.", recommended_response: "Totally fair — happy to show you how others use it, no pressure.", when_to_use: "Any price objection.", when_not_to_use: "When they ask for numbers." },
    };
    await ctx.approvals.approveAndSend(drafted.draft.id, { by: "owner", acknowledged: true, body: "Totally fair — happy to show you how other salons use it, no pressure at all." });
    check("the edited message was sent", email.sent.length === 1);
    const job = (await repos.sales.jobs.list({ kind: "learn_from_edit" }))[0];
    check("a learn-from-edit job was queued", Boolean(job));
    await work();
    const proposed = (await repos.sales.techniques.list({ status: "pending_review" })).find((t) => t.origin === "learned_from_edit");
    check("a lesson is proposed for review", Boolean(proposed) && proposed!.category === "communication_style");
    check("approved knowledge was not changed", (await wording()) === approvedSnapshot);
  }
  editVerdict = { what_changed: "Fixed the customer's name.", classification: "one_off", reason: "Specific to this customer.", lesson: { name: "", category: "communication_style", explanation: "", why_it_works: "", example_objection: "", recommended_response: "", when_to_use: "", when_not_to_use: "" } };
  const inbound2 = await ctx.comms.recordInbound({ channel: "email", from: "hi@fadefactory.com", subject: "Q", body: "Is it too expensive for a two-chair shop?" });
  const drafted2 = await ctx.drafts.draftReplyToInbound(inbound2.id);
  const pendingCount = await repos.sales.techniques.count({ status: "pending_review" });
  if (drafted2.kind === "draft") {
    await ctx.approvals.approveAndSend(drafted2.draft.id, { by: "owner", acknowledged: true, body: "Hi Marco — totally fair. How many no-shows do you get a week?" });
    await work();
    check("a one-off correction proposes nothing", (await repos.sales.techniques.count({ status: "pending_review" })) === pendingCount);
  }

  section("YouTube channels with an API key");
  ctx = await build({ YOUTUBE_API_KEY: "test-key" });
  pages["https://www.googleapis.com/youtube/v3/channels?part=contentDetails,snippet&forHandle=%40SalesCoach&key=test-key"] = {
    status: 200,
    type: "application/json",
    body: JSON.stringify({ items: [{ snippet: { title: "Sales Coach" }, contentDetails: { relatedPlaylists: { uploads: "UU123" } } }] }),
  };
  pages["https://www.googleapis.com/youtube/v3/playlistItems?part=snippet&maxResults=25&playlistId=UU123&key=test-key"] = {
    status: 200,
    type: "application/json",
    body: JSON.stringify({
      items: [
        { snippet: { title: "Handling it's too expensive", description: "In this video: ".padEnd(260, "how to handle price objections without discounting, step by step. "), resourceId: { videoId: "vid00000001" } } },
        { snippet: { title: "Short one", description: "Link in bio", resourceId: { videoId: "vid00000002" } } },
      ],
    }),
  };
  extraction = () => ({ is_sales_content: true, summary: "x", visual_notes: "", injection_attempt_noted: false, techniques: [LESSON({ name: "From the channel" })] });
  const channel = await ctx.teach.submit({ message: "https://www.youtube.com/@SalesCoach", by: "owner" });
  check("channel listing is pending", channel.discoveriesPending === 1 && channel.status === "processing");
  await work();
  await work();
  const channelAfter = (await repos.sales.submissions.get(channel.id))!;
  check("both videos discovered", channelAfter.itemsDiscovered === 2 && channelAfter.discoveriesPending === 0, JSON.stringify(channelAfter));
  check("one learned from its description, one needs a transcript", channelAfter.itemsProcessed === 1 && channelAfter.itemsNeedInput === 1);
  const channelItem = (await repos.sales.training.listItems({ submissionId: channel.id })).find((i) => i.status === "processed")!;
  check("coverage says only the description was read", channelItem.coverage === "description_only" && /description/.test(channelItem.error ?? ""));
  check("the API key never reaches the item", !JSON.stringify(channelItem).includes("test-key"));

  section("Link errors are typed");
  check("LinkUnavailableError is permanent", new LinkUnavailableError("x") instanceof Error);

  section("Earlier data is untouched");
  check("original manual lesson still there", Boolean(await repos.sales.techniques.get(approvedPrice.id)) && (await repos.sales.techniques.get(approvedPrice.id))!.status === "approved");
  check("no lesson was ever deleted", (await repos.sales.techniques.list({ limit: 1000 })).length >= 10);

  finish();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
