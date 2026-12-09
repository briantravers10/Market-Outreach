"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import {
  AI_HOURLY_LIMIT_KEY,
  AI_MONTHLY_CAP_KEY,
  MAX_DIRECT_UPLOAD_BYTES,
  MAX_UPLOAD_BYTES,
  TECHNIQUE_CATEGORIES,
  classifyUpload,
  disconnectInstagram,
  disconnectMailbox,
  OWNER_OUTCOMES,
  type OwnerOutcome,
  queueMailboxPolls,
  normalizeAddress,
  isProductSection,
  SENDER_NAME_KEY,
  type ProductEntryStatus,
  errorMessage,
  logSalesActivity,
  runSalesWorker,
  type TechniqueCategory,
  type TechniqueInput,
  type TechniqueStatus,
} from "@market-outreach/core";
import { getCurrentUser } from "./authActions";
import { isDemoMode } from "./demo";
import { getSalesContext } from "./salesData";
import { parseAmountToMinor } from "./spendActions";

/**
 * Server actions for Sales Training and the Sales Knowledge Base.
 *
 * Every action re-checks demo mode on the server (a disabled button is a hint,
 * not a control), and reports its outcome through the URL so the page shows
 * exactly what happened — including refusals, with the reason.
 */

const DEMO_MESSAGE = "This is the read-only demo; nothing can be changed here.";
const LIBRARY_PATH = "/sales/training/library";

function str(form: FormData, key: string): string {
  const value = form.get(key);
  return typeof value === "string" ? value.trim() : "";
}

async function actor(): Promise<string> {
  return (await getCurrentUser())?.email ?? "owner";
}

/**
 * A form's "back" field, accepted only when it is one of our own Sales pages.
 * Anything else (another site, "//host", a path outside /sales) falls back,
 * so a crafted form cannot turn an action into an open redirect.
 */
function backPath(form: FormData, fallback: string): string {
  const value = str(form, "back");
  return /^\/sales\/[a-z0-9/_-]*$/i.test(value) ? value : fallback;
}

/** Redirects back with a one-line result the page renders as a notice. */
function done(pathname: string, ok: boolean, message: string, extra: Record<string, string> = {}): never {
  revalidatePath(pathname);
  const params = new URLSearchParams({ notice: message.slice(0, 400), tone: ok ? "ok" : "error", ...extra });
  redirect(`${pathname}?${params.toString()}`);
}

// ---------------------------------------------------------------------------
// Sources and imports
// ---------------------------------------------------------------------------

export async function addInstagramAction(form: FormData): Promise<void> {
  const back = backPath(form, "/sales/training/sources");
  if (isDemoMode) done(back, false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  const result = await ctx.training.addInstagram(str(form, "input"), {
    label: str(form, "label") || undefined,
    allowMediaDownload: form.get("allowMedia") === "on",
    caption: str(form, "caption") || undefined,
    transcript: str(form, "transcript") || undefined,
  });
  done(back, result.ok, result.message);
}

export async function addNoteAction(form: FormData): Promise<void> {
  const back = backPath(form, "/sales/training/sources");
  if (isDemoMode) done(back, false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  const result = await ctx.training.addNote({ title: str(form, "title") || undefined, text: str(form, "text"), url: str(form, "url") || undefined });
  done(back, result.ok, result.message);
}

/** Small files (under 4 MB) posted straight through the form. */
export async function uploadTrainingFileAction(form: FormData): Promise<void> {
  const back = backPath(form, "/sales/training/sources");
  if (isDemoMode) done(back, false, DEMO_MESSAGE);
  const file = form.get("file");
  if (!(file instanceof File) || file.size === 0) done(back, false, "Choose a file to upload.");
  const upload = file as File;
  if (upload.size > MAX_DIRECT_UPLOAD_BYTES) {
    done(
      back,
      false,
      `${upload.name} is ${(upload.size / 1024 / 1024).toFixed(1)} MB. Files over 4 MB upload directly to storage — use the large-file uploader (needs Supabase Storage).`
    );
  }
  const ctx = await getSalesContext();
  const result = await ctx.training.addUpload({
    filename: upload.name,
    mimeType: upload.type,
    data: new Uint8Array(await upload.arrayBuffer()),
    title: str(form, "title") || undefined,
    transcript: str(form, "transcript") || undefined,
  });
  done(back, result.ok, result.message);
}

/**
 * Step one of a large upload: a short-lived signed link the browser PUTs the
 * file to, so the bytes never pass through a Vercel function.
 */
export async function createSignedUploadAction(input: {
  filename: string;
  mimeType: string;
  sizeBytes: number;
}): Promise<{ ok: true; uploadUrl: string; path: string } | { ok: false; message: string }> {
  if (isDemoMode) return { ok: false, message: DEMO_MESSAGE };
  if (!input.filename || !Number.isFinite(input.sizeBytes) || input.sizeBytes <= 0) return { ok: false, message: "No file." };
  if (input.sizeBytes > MAX_UPLOAD_BYTES) return { ok: false, message: "Files over 200 MB are not accepted. Export the audio only, or paste a transcript." };
  if (classifyUpload(input.filename, input.mimeType) === "unsupported") {
    return { ok: false, message: `${input.filename} is not a supported type (video, audio, image, PDF, Word, text or subtitles).` };
  }
  const ctx = await getSalesContext();
  if (!ctx.fileStore?.createSignedUpload) {
    return {
      ok: false,
      message: "Large uploads need Supabase Storage: set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY. Files under 4 MB and pasted transcripts work without it.",
    };
  }
  try {
    const safeName = input.filename.replace(/[^A-Za-z0-9._-]/g, "_").slice(-120);
    const signed = await ctx.fileStore.createSignedUpload(`uploads/${randomUUID()}/${safeName}`);
    return { ok: true, uploadUrl: signed.uploadUrl, path: signed.path };
  } catch (error) {
    return { ok: false, message: errorMessage(error) };
  }
}

/** Step two: the browser finished uploading; record and queue it. */
export async function registerUploadAction(input: {
  path: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  title?: string;
}): Promise<{ ok: boolean; message: string }> {
  if (isDemoMode) return { ok: false, message: DEMO_MESSAGE };
  const ctx = await getSalesContext();
  const result = await ctx.training.registerStoredUpload(input);
  revalidatePath("/sales/training", "layout");
  return { ok: result.ok, message: result.message };
}

export async function supplyItemTextAction(form: FormData): Promise<void> {
  const back = backPath(form, "/sales/training/sources");
  if (isDemoMode) done(back, false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  const result = await ctx.training.supplyItemText(str(form, "itemId"), {
    caption: str(form, "caption") || undefined,
    transcript: str(form, "transcript") || undefined,
  });
  done(back, result.ok, result.message);
}

export async function setSourceEnabledAction(form: FormData): Promise<void> {
  const back = backPath(form, "/sales/training/sources");
  if (isDemoMode) done(back, false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  const enabled = str(form, "enabled") === "1";
  await ctx.training.setEnabled(str(form, "sourceId"), enabled);
  done(back, true, enabled ? "Source enabled." : "Source disabled. Nothing new will be learned from it.");
}

export async function setAllowMediaAction(form: FormData): Promise<void> {
  const back = backPath(form, "/sales/training/sources");
  if (isDemoMode) done(back, false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  const allow = str(form, "allow") === "1";
  await ctx.training.setAllowMediaDownload(str(form, "sourceId"), allow);
  done(back, true, allow ? "Media from this account may be downloaded for transcription." : "Media will not be downloaded; captions only.");
}

export async function deleteSourceAction(form: FormData): Promise<void> {
  const back = backPath(form, "/sales/training/sources");
  if (isDemoMode) done(back, false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  await ctx.training.deleteSource(str(form, "sourceId"));
  done(back, true, "Source removed. Techniques already learned from it were kept; remove them in the knowledge base if you want.");
}

export async function syncSourceAction(form: FormData): Promise<void> {
  const back = backPath(form, "/sales/training/sources");
  if (isDemoMode) done(back, false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  const result = await ctx.training.requestSync(str(form, "sourceId"));
  done(back, result.ok, result.message);
}

export async function reprocessItemAction(form: FormData): Promise<void> {
  const back = backPath(form, "/sales/training/sources");
  if (isDemoMode) done(back, false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  await ctx.training.reprocessItem(str(form, "itemId"));
  done(back, true, "Queued to be processed again.");
}

export async function retryJobAction(form: FormData): Promise<void> {
  const back = backPath(form, "/sales/training/sources");
  if (isDemoMode) done(back, false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  const job = await ctx.queue.retry(str(form, "jobId"));
  done(back, Boolean(job), job ? "Job queued to run again now." : "That job no longer exists.");
}

/** "Process now": runs the same worker the cron runs, for up to ~50 seconds. */
export async function runWorkerNowAction(form: FormData): Promise<void> {
  const back = backPath(form, "/sales/training");
  if (isDemoMode) done(back, false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  let message: string;
  let ok = true;
  try {
    await ctx.queue.releaseWaiting();
    const summary = await runSalesWorker(ctx, { workerId: `dashboard-${randomUUID().slice(0, 8)}`, timeBudgetMs: 50_000 });
    const waitReason = summary.details.find((d) => d.outcome.startsWith("deferred: "))?.outcome.slice("deferred: ".length);
    message =
      summary.claimed === 0
        ? "Nothing was due."
        : `Ran ${summary.claimed} job(s): ${summary.succeeded} done, ${summary.retried} will retry, ${summary.dead} gave up.` +
          (waitReason ? ` Work is waiting: ${waitReason}` : "");
    ok = summary.dead === 0 && !waitReason;
  } catch (error) {
    ok = false;
    message = `The worker stopped: ${errorMessage(error)}`;
  }
  done(back, ok, message);
}

export async function setAiLimitsAction(form: FormData): Promise<void> {
  const back = backPath(form, "/sales/training");
  if (isDemoMode) done(back, false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  const capMinor = await parseAmountToMinor(str(form, "cap"));
  if (capMinor === null || capMinor < 0) done(back, false, "Enter the monthly AI budget in dollars, e.g. 25.");
  const hourly = Number.parseInt(str(form, "hourly"), 10);
  await ctx.repos.settings.set(AI_MONTHLY_CAP_KEY, String(capMinor));
  if (Number.isFinite(hourly) && hourly > 0) await ctx.repos.settings.set(AI_HOURLY_LIMIT_KEY, String(Math.min(hourly, 10_000)));
  await logSalesActivity(ctx.repos.sales.activity, "owner", "ai_limits_changed", `AI budget set to $${((capMinor as number) / 100).toFixed(2)} a month.`);
  done(back, true, (capMinor as number) === 0 ? "AI budget set to $0 — no paid AI calls will be made." : `AI budget set to $${((capMinor as number) / 100).toFixed(2)} a month.`);
}

// ---------------------------------------------------------------------------
// Knowledge base
// ---------------------------------------------------------------------------

function lines(value: string): string[] {
  return value
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

function techniqueFromForm(form: FormData): TechniqueInput | string {
  const name = str(form, "name");
  const category = str(form, "category");
  if (!name) return "A technique needs a name.";
  if (!(TECHNIQUE_CATEGORIES as readonly string[]).includes(category)) return "Choose a category.";
  const channels = form.getAll("channels").filter((c): c is "email" | "sms" => c === "email" || c === "sms");
  return {
    name,
    category: category as TechniqueCategory,
    explanation: str(form, "explanation"),
    whyItWorks: str(form, "whyItWorks"),
    exampleObjection: str(form, "exampleObjection"),
    recommendedResponse: str(form, "recommendedResponse"),
    alternativeResponses: lines(str(form, "alternativeResponses")),
    whenToUse: str(form, "whenToUse"),
    whenNotToUse: str(form, "whenNotToUse"),
    channels,
    tags: str(form, "tags")
      .split(",")
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean),
  };
}

export async function createTechniqueAction(form: FormData): Promise<void> {
  if (isDemoMode) done(LIBRARY_PATH, false, DEMO_MESSAGE);
  const input = techniqueFromForm(form);
  if (typeof input === "string") done(LIBRARY_PATH, false, input);
  const ctx = await getSalesContext();
  const { technique, created } = await ctx.kb.createManual(input as TechniqueInput, await actor());
  if (created && ctx.gateway.hasEmbeddings) await ctx.queue.enqueue("embed_technique", { techniqueId: technique.id }, { dedupeKey: `embed:${technique.id}` });
  done(LIBRARY_PATH, created, created ? `Added and approved “${technique.name}”.` : `That technique already exists as “${technique.name}”.`);
}

export async function updateTechniqueAction(form: FormData): Promise<void> {
  const id = str(form, "id");
  const back = `/sales/knowledge/${encodeURIComponent(id)}`;
  if (isDemoMode) done(back, false, DEMO_MESSAGE);
  const input = techniqueFromForm(form);
  if (typeof input === "string") done(back, false, input);
  const ctx = await getSalesContext();
  try {
    const updated = await ctx.kb.edit(id, input as TechniqueInput, await actor());
    if (!updated.embedding && ctx.gateway.hasEmbeddings) await ctx.queue.enqueue("embed_technique", { techniqueId: id }, { dedupeKey: `embed:${id}` });
  } catch (error) {
    done(back, false, errorMessage(error));
  }
  done(back, true, "Saved.");
}

export async function setTechniqueStatusAction(form: FormData): Promise<void> {
  const id = str(form, "id");
  const back = backPath(form, LIBRARY_PATH);
  if (isDemoMode) done(back, false, DEMO_MESSAGE);
  const status = str(form, "status") as TechniqueStatus;
  if (!["approved", "rejected", "disabled", "pending_review"].includes(status)) done(back, false, "Unknown status.");
  const ctx = await getSalesContext();
  try {
    const technique = await ctx.kb.setStatus(id, status, await actor());
    if (status === "approved" && !technique.embedding && ctx.gateway.hasEmbeddings) {
      await ctx.queue.enqueue("embed_technique", { techniqueId: id }, { dedupeKey: `embed:${id}` });
    }
    const verb = { approved: "Approved", rejected: "Rejected", disabled: "Disabled", pending_review: "Moved back to review" }[status];
    done(back, true, `${verb}: “${technique.name}”.`);
  } catch (error) {
    if (error && typeof error === "object" && "digest" in error) throw error; // let redirect() through
    done(back, false, errorMessage(error));
  }
}

export async function deleteTechniqueAction(form: FormData): Promise<void> {
  if (isDemoMode) done(LIBRARY_PATH, false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  await ctx.kb.delete(str(form, "id"), await actor());
  done(LIBRARY_PATH, true, "Lesson deleted.");
}

// ---------------------------------------------------------------------------
// Instagram
// ---------------------------------------------------------------------------

export async function disconnectInstagramAction(): Promise<void> {
  if (isDemoMode) done("/sales/instagram", false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  await disconnectInstagram(ctx.repos.sales);
  done("/sales/instagram", true, "Instagram disconnected and its stored token deleted. You can also remove the app in Facebook settings → Business Integrations.");
}

// ---------------------------------------------------------------------------
// Trellis product knowledge
// ---------------------------------------------------------------------------

function productStatus(value: string): ProductEntryStatus {
  return value === "draft" || value === "archived" ? value : "active";
}

export async function createProductEntryAction(form: FormData): Promise<void> {
  if (isDemoMode) done("/sales/product", false, DEMO_MESSAGE);
  const section = str(form, "section");
  if (!isProductSection(section)) done("/sales/product", false, "Choose a section.");
  const ctx = await getSalesContext();
  try {
    const entry = await ctx.product.create(
      { section: section as never, title: str(form, "title"), body: str(form, "body"), status: productStatus(str(form, "status")) },
      await actor()
    );
    if (ctx.gateway.hasEmbeddings) await ctx.queue.enqueue("embed_product_entry", { entryId: entry.id }, { dedupeKey: `embed_product:${entry.id}` });
  } catch (error) {
    done("/sales/product", false, errorMessage(error));
  }
  done("/sales/product", true, "Added. The AI Sales Agent uses active entries from its next draft.");
}

export async function updateProductEntryAction(form: FormData): Promise<void> {
  if (isDemoMode) done("/sales/product", false, DEMO_MESSAGE);
  const id = str(form, "id");
  const section = str(form, "section");
  const ctx = await getSalesContext();
  try {
    const entry = await ctx.product.update(
      id,
      { section: isProductSection(section) ? section : undefined, title: str(form, "title"), body: str(form, "body"), status: productStatus(str(form, "status")) },
      await actor()
    );
    if (!entry.embedding && ctx.gateway.hasEmbeddings) await ctx.queue.enqueue("embed_product_entry", { entryId: id }, { dedupeKey: `embed_product:${id}` });
  } catch (error) {
    done("/sales/product", false, errorMessage(error));
  }
  done("/sales/product", true, "Saved. The previous wording is kept in its history.");
}

export async function deleteProductEntryAction(form: FormData): Promise<void> {
  if (isDemoMode) done("/sales/product", false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  await ctx.product.delete(str(form, "id"), await actor());
  done("/sales/product", true, "Deleted.");
}

// ---------------------------------------------------------------------------
// AI Sales Agent
// ---------------------------------------------------------------------------

export async function practiceDraftAction(form: FormData): Promise<void> {
  if (isDemoMode) done("/sales/agent", false, DEMO_MESSAGE);
  const body = str(form, "message");
  if (body.length < 2) done("/sales/agent", false, "Paste the customer's message.");
  const channel = str(form, "channel") === "sms" ? "sms" : "email";
  const ctx = await getSalesContext();
  const leadEmail = str(form, "leadEmail");
  const lead = leadEmail ? (await ctx.repos.sales.leads.findByEmail(normalizeAddress("email", leadEmail)))[0] ?? null : null;
  const earlier = str(form, "earlier");
  let outcome;
  try {
    outcome = await ctx.drafts.practice({
      channel,
      from: lead?.email ?? "(practice)",
      subject: channel === "email" ? str(form, "subject") || null : null,
      body,
      history: earlier ? [{ direction: "outbound", subject: null, body: earlier, at: new Date().toISOString() }] : [],
      lead,
      contactName: str(form, "contactName") || null,
      businessName: str(form, "businessName") || lead?.businessName || null,
    });
  } catch (error) {
    done("/sales/agent", false, errorMessage(error));
  }
  if (outcome!.kind === "draft") done("/sales/agent", true, "Draft written. Nothing was sent.", { draft: outcome!.draft.id });
  done("/sales/agent", outcome!.kind !== "blocked", outcome!.message);
}

/** Revise or regenerate any draft. `back` decides where the result is shown. */
export async function reviseDraftAction(form: FormData): Promise<void> {
  const back = backPath(form, "/sales/agent");
  if (isDemoMode) done(back, false, DEMO_MESSAGE);
  const id = str(form, "id");
  const instruction = str(form, "instruction");
  const ctx = await getSalesContext();
  let outcome;
  try {
    outcome = instruction ? await ctx.drafts.revise(id, instruction, await actor()) : await ctx.drafts.regenerate(id, await actor());
  } catch (error) {
    done(back, false, errorMessage(error), { draft: id });
  }
  if (outcome!.kind === "draft") done(back, true, instruction ? "Revised." : "Here is a different version.", { draft: outcome!.draft.id });
  done(back, false, outcome!.message, { draft: id });
}

export async function setSenderNameAction(form: FormData): Promise<void> {
  if (isDemoMode) done("/sales/agent", false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  const name = str(form, "senderName").slice(0, 80);
  await ctx.repos.settings.set(SENDER_NAME_KEY, name);
  done("/sales/agent", true, name ? `Replies will be signed “${name}”.` : "Replies will have no sign-off name.");
}

export async function addOptOutAction(form: FormData): Promise<void> {
  if (isDemoMode) done("/sales/agent", false, DEMO_MESSAGE);
  const address = str(form, "address");
  const channel = address.includes("@") ? "email" : "sms";
  if (!address) done("/sales/agent", false, "Enter an email address or phone number.");
  const ctx = await getSalesContext();
  const { lead } = await ctx.drafts.matchLead(channel, address, null);
  await ctx.drafts.recordOptOut({ channel, address, lead, reason: str(form, "reason") || "Added by the owner", sourceCommunicationId: null, createdBy: "owner" });
  done("/sales/agent", true, `${address} will not be contacted${lead ? ` (nor ${lead.businessName}'s other details)` : ""}.`);
}

export async function removeOptOutAction(form: FormData): Promise<void> {
  if (isDemoMode) done("/sales/agent", false, DEMO_MESSAGE);
  if (str(form, "confirm") !== "yes") done("/sales/agent", false, "Tick the box to confirm they asked to hear from you again.");
  const ctx = await getSalesContext();
  await ctx.repos.sales.optOuts.remove(str(form, "id"));
  await logSalesActivity(ctx.repos.sales.activity, "owner", "opt_out_removed", `Removed an opt-out (${str(form, "address")}) — owner confirmed they asked to be contacted again.`, { level: "warn" });
  done("/sales/agent", true, "Opt-out removed.");
}

// ---------------------------------------------------------------------------
// Inbox & Drafts
// ---------------------------------------------------------------------------

const INBOX = "/sales/inbox";

/**
 * Approve & send, or Edit & send (when `mode` is "edit", the edited body and
 * subject from the form are what is approved and sent).
 */
export async function approveSendAction(form: FormData): Promise<void> {
  if (isDemoMode) done(INBOX, false, DEMO_MESSAGE);
  const id = str(form, "id");
  const edit = str(form, "mode") === "edit";
  const ctx = await getSalesContext();
  let result;
  try {
    result = await ctx.approvals.approveAndSend(id, {
      by: await actor(),
      acknowledged: form.get("acknowledged") === "yes",
      shownHash: edit ? undefined : str(form, "shown") || undefined,
      body: edit ? String(form.get("body") ?? "") : undefined,
      subject: edit ? str(form, "subject") || null : undefined,
    });
  } catch (error) {
    done(INBOX, false, errorMessage(error), { draft: id });
  }
  done(INBOX, result!.ok, result!.message, result!.ok ? {} : { draft: id });
}

export async function saveDraftAction(form: FormData): Promise<void> {
  if (isDemoMode) done(INBOX, false, DEMO_MESSAGE);
  const id = str(form, "id");
  const ctx = await getSalesContext();
  const result = await ctx.approvals.saveEdits(id, { by: await actor(), body: String(form.get("body") ?? ""), subject: str(form, "subject") || null });
  done(INBOX, result.ok, result.message, { draft: id });
}

export async function rejectDraftAction(form: FormData): Promise<void> {
  if (isDemoMode) done(INBOX, false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  const result = await ctx.approvals.reject(str(form, "id"), { by: await actor(), reason: str(form, "reason") || undefined });
  done(INBOX, result.ok, result.message);
}

export async function draftFeedbackAction(form: FormData): Promise<void> {
  const back = backPath(form, INBOX);
  if (isDemoMode) done(back, false, DEMO_MESSAGE);
  const id = str(form, "id");
  const ctx = await getSalesContext();
  const result = await ctx.approvals.feedback(id, { rating: str(form, "rating") === "negative" ? "negative" : "positive", note: str(form, "note") || undefined });
  done(back, result.ok, result.message, { draft: id });
}

export async function disconnectMailboxAction(form: FormData): Promise<void> {
  if (isDemoMode) done(INBOX, false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  await disconnectMailbox(ctx.repos, str(form, "id"));
  done(INBOX, true, "Mailbox disconnected and its stored tokens deleted. Nothing more will be read from it or sent through it.");
}

/** Checks connected mailboxes now and drafts replies to anything new, within one request. */
export async function checkMailNowAction(): Promise<void> {
  if (isDemoMode) done(INBOX, false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  await queueMailboxPolls(ctx.repos, ctx.queue);
  const summary = await runSalesWorker(ctx, { workerId: `inbox-${randomUUID().slice(0, 8)}`, timeBudgetMs: 50_000, limit: 20 });
  done(
    INBOX,
    summary.dead === 0,
    summary.claimed === 0 ? "Nothing new to do." : `Checked: ${summary.succeeded} step(s) done${summary.deferred ? `, ${summary.deferred} waiting (see Sales Training → What is connected)` : ""}${summary.retried ? `, ${summary.retried} to retry` : ""}.`
  );
}

// ---------------------------------------------------------------------------
// Outcomes and suggestions
// ---------------------------------------------------------------------------

const ANALYTICS = "/sales/analytics";

export async function recordOutcomeAction(form: FormData): Promise<void> {
  if (isDemoMode) done(INBOX, false, DEMO_MESSAGE);
  const id = str(form, "id");
  const kind = str(form, "kind") as OwnerOutcome;
  if (!(OWNER_OUTCOMES as readonly string[]).includes(kind)) done(INBOX, false, "Unknown outcome.", { draft: id });
  const ctx = await getSalesContext();
  const result = await ctx.learning.recordOwnerOutcome(id, kind, { by: await actor(), notes: str(form, "notes") || undefined });
  done(INBOX, result.ok, result.message, { draft: id });
}

export async function generateProposalsAction(): Promise<void> {
  if (isDemoMode) done(ANALYTICS, false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  let message: string;
  let ok = true;
  try {
    message = (await ctx.learning.generateProposals()).message;
  } catch (error) {
    ok = false;
    message = errorMessage(error);
  }
  done(ANALYTICS, ok, message);
}

export async function acceptProposalAction(form: FormData): Promise<void> {
  if (isDemoMode) done(ANALYTICS, false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  let result;
  try {
    result = await ctx.learning.acceptProposal(str(form, "id"), await actor());
  } catch (error) {
    done(ANALYTICS, false, errorMessage(error));
  }
  done(ANALYTICS, result!.ok, result!.message);
}

export async function dismissProposalAction(form: FormData): Promise<void> {
  if (isDemoMode) done(ANALYTICS, false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  const result = await ctx.learning.dismissProposal(str(form, "id"), await actor());
  done(ANALYTICS, result.ok, result.message);
}

// ---------------------------------------------------------------------------
// Teach your AI / Review / Knowledge Library
// ---------------------------------------------------------------------------

const TEACH = "/sales/training";
const REVIEW = "/sales/training/review";
const LIBRARY = "/sales/training/library";

/** Total bytes accepted through the form itself; larger files go straight to storage. */
const MAX_TEACH_FORM_BYTES = 3.5 * 1024 * 1024;

/**
 * The single "Teach your AI" box. Called from the client composer, which has
 * already sent any large attachments to storage and passes their paths.
 */
export async function teachSubmitAction(form: FormData): Promise<{ ok: boolean; message: string; submissionId?: string }> {
  if (isDemoMode) return { ok: false, message: DEMO_MESSAGE };
  const message = str(form, "message");
  const files: Array<{ filename: string; mimeType: string; data: Uint8Array }> = [];
  let total = 0;
  for (const entry of form.getAll("files")) {
    if (!(entry instanceof File) || entry.size === 0) continue;
    total += entry.size;
    if (total > MAX_TEACH_FORM_BYTES) return { ok: false, message: "Attachments sent together must be under 3.5 MB. Larger files are uploaded to storage separately." };
    files.push({ filename: entry.name, mimeType: entry.type, data: new Uint8Array(await entry.arrayBuffer()) });
  }
  let storedUploads: Array<{ path: string; filename: string; mimeType: string; sizeBytes: number }> = [];
  try {
    const parsed = JSON.parse(str(form, "stored") || "[]") as unknown;
    if (Array.isArray(parsed)) {
      storedUploads = parsed
        .filter((u): u is Record<string, unknown> => Boolean(u) && typeof u === "object")
        .map((u) => ({ path: String(u.path ?? ""), filename: String(u.filename ?? "file"), mimeType: String(u.mimeType ?? ""), sizeBytes: Number(u.sizeBytes ?? 0) }))
        .slice(0, 20);
    }
  } catch {
    return { ok: false, message: "The attachment list was malformed; try again." };
  }
  try {
    const ctx = await getSalesContext();
    const submission = await ctx.teach.submit({ message, files, storedUploads, by: await actor() });
    revalidatePath(TEACH, "layout");
    const parts = [
      submission.recognised.length ? `Got it: ${submission.recognised.length} thing(s) to learn from.` : "",
      submission.problems.length ? `${submission.problems.length} could not be used — see below.` : "",
    ].filter(Boolean);
    return { ok: submission.recognised.length > 0, message: parts.join(" ") || "Nothing to learn from.", submissionId: submission.id };
  } catch (error) {
    return { ok: false, message: errorMessage(error) };
  }
}

export async function retrySubmissionAction(form: FormData): Promise<void> {
  if (isDemoMode) done(TEACH, false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  const count = await ctx.teach.retryFailed(str(form, "submissionId"));
  done(TEACH, count > 0, count > 0 ? `Trying ${count} item(s) again.` : "Nothing had failed.");
}

export async function approveLessonAction(form: FormData): Promise<void> {
  const back = backPath(form, REVIEW);
  if (isDemoMode) done(back, false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  try {
    const lesson = await ctx.review.approve(str(form, "id"), await actor());
    done(back, true, `Approved “${lesson.name}”. It will guide replies from now on.`);
  } catch (error) {
    if (error && typeof error === "object" && "digest" in error) throw error;
    done(back, false, errorMessage(error));
  }
}

export async function rejectLessonAction(form: FormData): Promise<void> {
  const back = backPath(form, REVIEW);
  if (isDemoMode) done(back, false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  try {
    const lesson = await ctx.review.reject(str(form, "id"), await actor());
    done(back, true, `Rejected “${lesson.name}”. It will not be used.`);
  } catch (error) {
    if (error && typeof error === "object" && "digest" in error) throw error;
    done(back, false, errorMessage(error));
  }
}

export async function approveAllLessonsAction(form: FormData): Promise<void> {
  const back = backPath(form, REVIEW);
  if (isDemoMode) done(back, false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  const result = await ctx.review.approveAll(await actor(), { submissionId: str(form, "submissionId") || undefined });
  done(
    back,
    true,
    `Approved ${result.approved} lesson(s).` +
      (result.heldBack ? ` ${result.heldBack} flagged as a duplicate or conflict were left for you to decide one by one.` : "")
  );
}

export async function requestLessonChangesAction(form: FormData): Promise<void> {
  const id = str(form, "id");
  const back = backPath(form, REVIEW);
  if (isDemoMode) done(back, false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  try {
    const lesson = await ctx.review.requestChanges(id, str(form, "feedback"), await actor());
    done(back, true, `Revised “${lesson.name}” — have a look and approve it if it is right now.`, { focus: id });
  } catch (error) {
    if (error && typeof error === "object" && "digest" in error) throw error;
    done(back, false, errorMessage(error), { focus: id });
  }
}

export async function setLessonActiveAction(form: FormData): Promise<void> {
  const back = backPath(form, LIBRARY);
  if (isDemoMode) done(back, false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  const active = str(form, "active") === "1";
  try {
    const lesson = await ctx.kb.setStatus(str(form, "id"), active ? "approved" : "disabled", await actor());
    if (active && !lesson.embedding && ctx.gateway.hasEmbeddings) await ctx.queue.enqueue("embed_technique", { techniqueId: lesson.id }, { dedupeKey: `embed:${lesson.id}` });
    done(back, true, active ? `“${lesson.name}” is active again.` : `“${lesson.name}” is disabled and will not be used. It stays in the library.`);
  } catch (error) {
    if (error && typeof error === "object" && "digest" in error) throw error;
    done(back, false, errorMessage(error));
  }
}
