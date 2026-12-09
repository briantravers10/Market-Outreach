import { randomUUID } from "node:crypto";
import type { SalesRepositories, TeachSubmission } from "../types";
import type { AddResult, TrainingService } from "../training/trainingService";
import { logSalesActivity } from "../util";
import { LINK_KIND_LABELS, normalizeLink, parseTeachInput, type TeachLink } from "./inputParser";

/**
 * "Teach your AI": one box, anything in it.
 *
 * The owner pastes links, attaches files, or just writes. This works out what
 * each part is, hands every piece to the existing training pipeline (so all
 * the queueing, retries, deduplication and cost limits apply), and records a
 * submission so the owner can watch progress: discovered, processed, skipped,
 * failed. It never invents content it could not read; anything it cannot use
 * is reported back with what the owner can do instead.
 */

export interface TeachServiceDeps {
  repos: SalesRepositories;
  training: TrainingService;
  instagramConnected: boolean;
  /** Whether a YouTube Data API key is configured (needed to list a channel). */
  youtubeApiAvailable: boolean;
  now?: () => Date;
}

export interface TeachFile {
  filename: string;
  mimeType: string;
  data: Uint8Array;
}

export interface TeachStoredUpload {
  path: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
}

/** Text at least this long is lesson material in its own right, even next to a link. */
const STANDALONE_TEXT_CHARS = 120;
const MIN_TEXT_CHARS = 20;

export class TeachService {
  private readonly now: () => Date;

  constructor(private readonly deps: TeachServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  async submit(input: { message: string; files?: TeachFile[]; storedUploads?: TeachStoredUpload[]; by: string | null }): Promise<TeachSubmission> {
    const message = (input.message ?? "").slice(0, 100_000);
    const files = input.files ?? [];
    const stored = input.storedUploads ?? [];
    const parsed = parseTeachInput(message);
    const nowIso = this.now().toISOString();

    const submission: TeachSubmission = {
      id: randomUUID(),
      message,
      attachments: [...files.map((f) => ({ name: f.filename, kind: f.mimeType || "file" })), ...stored.map((f) => ({ name: f.filename, kind: f.mimeType || "file" }))],
      recognised: [],
      problems: [],
      status: "processing",
      itemsDiscovered: 0,
      itemsProcessed: 0,
      itemsSkipped: 0,
      itemsFailed: 0,
      itemsNeedInput: 0,
      lessonsCreated: 0,
      discoveriesPending: 0,
      createdBy: input.by,
      createdAt: nowIso,
      updatedAt: nowIso,
      finishedAt: null,
    };

    if (!parsed.links.length && !files.length && !stored.length && parsed.text.trim().length < MIN_TEXT_CHARS) {
      submission.problems.push("There is nothing to learn from yet. Paste a link, attach a file, or write a sentence or two about how you sell.");
      submission.status = "needs_attention";
      submission.finishedAt = nowIso;
      return this.deps.repos.submissions.create(submission);
    }
    await this.deps.repos.submissions.create(submission);

    const text = parsed.text.trim();
    const hasMaterial = parsed.links.length > 0 || files.length > 0 || stored.length > 0;
    // Short words next to a link are instructions about it ("use this when
    // they say it's too expensive"), not a lesson of their own.
    const ownerNote = hasMaterial && text ? text : null;
    const context = { submissionId: submission.id, ownerNote };

    for (const link of parsed.links) await this.addLink(link, submission, context);

    for (const file of files) {
      const result = await this.deps.training.addUpload({ filename: file.filename, mimeType: file.mimeType, data: file.data }, context);
      this.note(submission, result, `File: ${file.filename}`);
    }
    for (const upload of stored) {
      const result = await this.deps.training.registerStoredUpload(upload, context);
      this.note(submission, result, `File: ${upload.filename}`);
    }

    if (text.length >= MIN_TEXT_CHARS && (!hasMaterial || text.length >= STANDALONE_TEXT_CHARS)) {
      const result = await this.deps.training.addNote({ title: firstLine(text), text }, { submissionId: submission.id });
      this.note(submission, result, hasMaterial ? "Your written notes" : describeText(text));
    } else if (ownerNote) {
      submission.recognised.push(`Your note, applied to everything above: "${ownerNote.slice(0, 140)}${ownerNote.length > 140 ? "…" : ""}"`);
    }

    await this.deps.repos.submissions.update({ ...submission, updatedAt: this.now().toISOString() });
    const refreshed = (await this.deps.repos.submissions.refresh(submission.id, this.now().toISOString())) ?? submission;
    await logSalesActivity(
      this.deps.repos.activity,
      "owner",
      "teach_submitted",
      `Taught the AI: ${submission.recognised.length} thing(s) recognised${submission.problems.length ? `, ${submission.problems.length} could not be used` : ""}.`,
      { subjectType: "submission", subjectId: submission.id, now: this.now }
    );
    return refreshed;
  }

  private note(submission: TeachSubmission, result: AddResult, label: string): void {
    if (!result.ok) submission.problems.push(`${label}: ${result.message}`);
    else submission.recognised.push(result.duplicate ? `${label} — ${result.message}` : label);
  }

  private async addLink(link: TeachLink, submission: TeachSubmission, context: { submissionId: string; ownerNote: string | null }): Promise<void> {
    const label = `${LINK_KIND_LABELS[link.kind]}: ${shortUrl(link.url)}`;
    const t = this.deps.training;
    switch (link.kind) {
      case "instagram_account": {
        if (!this.deps.instagramConnected) {
          submission.problems.push(
            `${label} — reading a whole Instagram account needs your Instagram professional account connected (Library → Settings). Until then, paste links to individual Reels with their caption, or attach the videos.`
          );
          // Still saved as a source, so it syncs as soon as Instagram is connected.
          const result = await t.addInstagram(link.url, {}, context);
          if (result.ok && !result.duplicate) submission.recognised.push(`${label} — saved; it will be read once Instagram is connected`);
          return;
        }
        const result = await t.addInstagram(link.url, {}, context);
        if (result.ok && !result.duplicate) submission.discoveriesPending += 1;
        this.note(submission, result, result.ok && !result.duplicate ? `${label} — listing its public posts` : label);
        return;
      }
      case "instagram_post": {
        const result = await t.addInstagram(link.url, {}, context);
        this.note(submission, result, label);
        return;
      }
      case "youtube_video": {
        const result = await t.addLink(
          { url: link.url, dedupeKey: `yt:${link.videoId}`, label: "YouTube video", sourceKind: "video_link", itemKind: "video_link", fetch: "youtube", videoId: link.videoId },
          context
        );
        this.note(submission, result, label);
        return;
      }
      case "tiktok_video": {
        const result = await t.addLink(
          { url: link.url, dedupeKey: `tt:${link.videoId}`, label: link.username ? `@${link.username} on TikTok` : "TikTok video", sourceKind: "video_link", itemKind: "video_link", fetch: "tiktok" },
          context
        );
        this.note(submission, result, label);
        return;
      }
      case "youtube_channel": {
        if (!this.deps.youtubeApiAvailable) {
          submission.problems.push(
            `${label} — listing a whole YouTube channel needs a YouTube Data API key, which is not set up yet. Paste links to the specific videos you want me to learn from instead.`
          );
          return;
        }
        const result = await t.addYoutubeChannel({ url: link.url, handle: link.handle, channelId: link.channelId }, context);
        if (result.ok && !result.duplicate) submission.discoveriesPending += 1;
        this.note(submission, result, result.ok && !result.duplicate ? `${label} — listing its recent videos` : label);
        return;
      }
      case "tiktok_account":
        submission.problems.push(
          `${label} — TikTok does not let apps list an account's videos. Paste links to the specific videos, or save them and attach the files.`
        );
        return;
      case "web_page": {
        const url = normalizeLink(link.url);
        const result = await t.addLink(
          { url: link.url, dedupeKey: `url:${url}`, label: new URL(url).hostname, sourceKind: "web_page", itemKind: "article", fetch: "web" },
          context
        );
        this.note(submission, result, label);
        return;
      }
    }
  }

  /** Re-queues the failed items of a submission. Items waiting for the owner's input are left alone. */
  async retryFailed(submissionId: string): Promise<number> {
    const items = await this.deps.repos.training.listItems({ submissionId, status: "failed", limit: 500 });
    for (const item of items) await this.deps.training.enqueueItem(item.id);
    // The owner asked for it now: run each item's job at once with a fresh
    // set of attempts instead of waiting out the backoff.
    const ids = new Set(items.map((i) => i.id));
    if (ids.size) {
      const nowIso = this.now().toISOString();
      const jobs = await this.deps.repos.jobs.list({ kind: "process_item", status: ["queued", "failed", "dead"], limit: 2000 });
      for (const job of jobs.filter((j) => ids.has(String(j.payload.itemId ?? "")))) {
        await this.deps.repos.jobs.update({ ...job, status: "queued", attempts: 0, runAfter: nowIso, lastError: null, finishedAt: null, updatedAt: nowIso });
      }
    }
    if (items.length) await this.deps.repos.submissions.refresh(submissionId, this.now().toISOString());
    return items.length;
  }

  /** Called when an account or channel listing finished (or gave up), so the submission stops waiting for it. */
  async discoveryFinished(sourceId: string, problem?: string): Promise<void> {
    const source = await this.deps.repos.training.getSource(sourceId);
    if (!source?.submissionId) return;
    const submission = await this.deps.repos.submissions.get(source.submissionId);
    if (!submission) return;
    if (submission.discoveriesPending <= 0 && !problem) return;
    await this.deps.repos.submissions.update({
      ...submission,
      discoveriesPending: Math.max(0, submission.discoveriesPending - 1),
      problems: problem ? [...submission.problems, `${source.label}: ${problem}`] : submission.problems,
      updatedAt: this.now().toISOString(),
    });
    await this.deps.repos.submissions.refresh(submission.id, this.now().toISOString());
  }
}

function shortUrl(url: string): string {
  return url.replace(/^https?:\/\/(www\.)?/, "").slice(0, 80);
}

function firstLine(text: string): string {
  const line = text.split("\n").find((l) => l.trim())?.trim() ?? text;
  return line.length > 80 ? `${line.slice(0, 77)}…` : line;
}

/** A plain description of pasted text, so the owner sees it was understood. */
function describeText(text: string): string {
  if (/^(from|to|subject|sent|date):/im.test(text) || /^>/m.test(text) || /\bwrote:\s*$/m.test(text)) return "An email conversation";
  if (/^\s*(\w[\w .'-]{0,30}):\s/m.test(text) && text.split("\n").filter((l) => /^\s*\w[\w .'-]{0,30}:\s/.test(l)).length >= 3) return "A script or conversation";
  return text.length > 400 ? "Your written material" : "Your instructions";
}
