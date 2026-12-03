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

function str(form: FormData, key: string): string {
  const value = form.get(key);
  return typeof value === "string" ? value.trim() : "";
}

async function actor(): Promise<string> {
  return (await getCurrentUser())?.email ?? "owner";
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
  if (isDemoMode) done("/sales/training", false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  const result = await ctx.training.addInstagram(str(form, "input"), {
    label: str(form, "label") || undefined,
    allowMediaDownload: form.get("allowMedia") === "on",
    caption: str(form, "caption") || undefined,
    transcript: str(form, "transcript") || undefined,
  });
  done("/sales/training", result.ok, result.message);
}

export async function addNoteAction(form: FormData): Promise<void> {
  if (isDemoMode) done("/sales/training", false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  const result = await ctx.training.addNote({ title: str(form, "title") || undefined, text: str(form, "text"), url: str(form, "url") || undefined });
  done("/sales/training", result.ok, result.message);
}

/** Small files (under 4 MB) posted straight through the form. */
export async function uploadTrainingFileAction(form: FormData): Promise<void> {
  if (isDemoMode) done("/sales/training", false, DEMO_MESSAGE);
  const file = form.get("file");
  if (!(file instanceof File) || file.size === 0) done("/sales/training", false, "Choose a file to upload.");
  const upload = file as File;
  if (upload.size > MAX_DIRECT_UPLOAD_BYTES) {
    done(
      "/sales/training",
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
  done("/sales/training", result.ok, result.message);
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
  revalidatePath("/sales/training");
  return { ok: result.ok, message: result.message };
}

export async function supplyItemTextAction(form: FormData): Promise<void> {
  if (isDemoMode) done("/sales/training", false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  const result = await ctx.training.supplyItemText(str(form, "itemId"), {
    caption: str(form, "caption") || undefined,
    transcript: str(form, "transcript") || undefined,
  });
  done("/sales/training", result.ok, result.message);
}

export async function setSourceEnabledAction(form: FormData): Promise<void> {
  if (isDemoMode) done("/sales/training", false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  const enabled = str(form, "enabled") === "1";
  await ctx.training.setEnabled(str(form, "sourceId"), enabled);
  done("/sales/training", true, enabled ? "Source enabled." : "Source disabled. Nothing new will be learned from it.");
}

export async function setAllowMediaAction(form: FormData): Promise<void> {
  if (isDemoMode) done("/sales/training", false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  const allow = str(form, "allow") === "1";
  await ctx.training.setAllowMediaDownload(str(form, "sourceId"), allow);
  done("/sales/training", true, allow ? "Media from this account may be downloaded for transcription." : "Media will not be downloaded; captions only.");
}

export async function deleteSourceAction(form: FormData): Promise<void> {
  if (isDemoMode) done("/sales/training", false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  await ctx.training.deleteSource(str(form, "sourceId"));
  done("/sales/training", true, "Source removed. Techniques already learned from it were kept; remove them in the knowledge base if you want.");
}

export async function syncSourceAction(form: FormData): Promise<void> {
  if (isDemoMode) done("/sales/training", false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  const result = await ctx.training.requestSync(str(form, "sourceId"));
  done("/sales/training", result.ok, result.message);
}

export async function reprocessItemAction(form: FormData): Promise<void> {
  if (isDemoMode) done("/sales/training", false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  await ctx.training.reprocessItem(str(form, "itemId"));
  done("/sales/training", true, "Queued to be processed again.");
}

export async function retryJobAction(form: FormData): Promise<void> {
  if (isDemoMode) done("/sales/training", false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  const job = await ctx.queue.retry(str(form, "jobId"));
  done("/sales/training", Boolean(job), job ? "Job queued to run again now." : "That job no longer exists.");
}

/** "Process now": runs the same worker the cron runs, for up to ~50 seconds. */
export async function runWorkerNowAction(form: FormData): Promise<void> {
  const back = str(form, "back") || "/sales/training";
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
  const back = str(form, "back") || "/sales/training";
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
  if (isDemoMode) done("/sales/knowledge", false, DEMO_MESSAGE);
  const input = techniqueFromForm(form);
  if (typeof input === "string") done("/sales/knowledge", false, input);
  const ctx = await getSalesContext();
  const { technique, created } = await ctx.kb.createManual(input as TechniqueInput, await actor());
  if (created && ctx.gateway.hasEmbeddings) await ctx.queue.enqueue("embed_technique", { techniqueId: technique.id }, { dedupeKey: `embed:${technique.id}` });
  done("/sales/knowledge", created, created ? `Added and approved “${technique.name}”.` : `That technique already exists as “${technique.name}”.`);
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
  const back = str(form, "back") || "/sales/knowledge";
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
  if (isDemoMode) done("/sales/knowledge", false, DEMO_MESSAGE);
  const ctx = await getSalesContext();
  await ctx.kb.delete(str(form, "id"), await actor());
  done("/sales/knowledge", true, "Technique deleted.");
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
