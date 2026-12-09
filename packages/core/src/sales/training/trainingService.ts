import { randomUUID } from "node:crypto";
import type { SalesQueue } from "../queue/salesQueue";
import type {
  SalesRepositories,
  TrainingCoverage,
  TrainingItem,
  TrainingItemKind,
  TrainingSource,
  TrainingSourceKind,
} from "../types";
import { logSalesActivity, sha256 } from "../util";
import { classifyUpload, extractUploadText } from "./documentText";
import type { FileStore } from "./fileStore";
import { parseInstagramInput } from "./instagramUrls";

/**
 * Everything the owner can add on the Sales Training page.
 *
 * Each method records what was added and queues the work; none of them does
 * the slow part (download, transcribe, extract) inline. That happens in the
 * queue worker, so adding a source returns at once and the page never waits
 * on a model.
 */

export const MAX_DIRECT_UPLOAD_BYTES = 4 * 1024 * 1024;
export const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;

export interface TrainingServiceDeps {
  repos: SalesRepositories;
  queue: SalesQueue;
  fileStore: FileStore | null;
  /** Whether an Instagram professional account is connected (Business Discovery is possible). */
  instagramConnected: boolean;
  now?: () => Date;
}

/** Links an import to the "Teach your AI" message it came from, with the owner's words around it. */
export interface TeachContext {
  submissionId?: string | null;
  /** What the owner wrote alongside (e.g. "use this when they say it's too expensive"). */
  ownerNote?: string | null;
}

function contextFields(context: TeachContext | undefined): { submissionId: string | null } {
  return { submissionId: context?.submissionId ?? null };
}

function contextMetadata(context: TeachContext | undefined): Record<string, unknown> {
  return context?.ownerNote ? { ownerNote: context.ownerNote.slice(0, 2000) } : {};
}

export type AddResult =
  | { ok: true; message: string; sourceId: string; itemId?: string; duplicate?: boolean }
  | { ok: false; message: string };

function itemKindForUpload(kind: ReturnType<typeof classifyUpload>): TrainingItemKind {
  if (kind === "video" || kind === "audio") return "video";
  if (kind === "image") return "image";
  if (kind === "subtitle") return "transcript";
  return "document";
}

function sourceKindForUpload(kind: ReturnType<typeof classifyUpload>): TrainingSourceKind {
  if (kind === "video" || kind === "audio") return "video_upload";
  if (kind === "image") return "image_upload";
  if (kind === "subtitle") return "transcript";
  return "document_upload";
}

export class TrainingService {
  private readonly now: () => Date;

  constructor(private readonly deps: TrainingServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  private newSource(kind: TrainingSourceKind, label: string, extra: Partial<TrainingSource> = {}): TrainingSource {
    const timestamp = this.now().toISOString();
    return {
      id: randomUUID(),
      kind,
      label: label.slice(0, 200),
      url: null,
      instagramUsername: null,
      enabled: true,
      allowMediaDownload: false,
      status: "pending",
      lastCheckedAt: null,
      lastSuccessAt: null,
      lastError: null,
      itemsFound: 0,
      itemsProcessed: 0,
      itemsFailed: 0,
      notes: null,
      submissionId: null,
      createdAt: timestamp,
      updatedAt: timestamp,
      ...extra,
    };
  }

  private newItem(sourceId: string, dedupeKey: string, kind: TrainingItemKind, extra: Partial<TrainingItem> = {}): TrainingItem {
    const timestamp = this.now().toISOString();
    return {
      id: randomUUID(),
      sourceId,
      dedupeKey,
      kind,
      title: null,
      externalId: null,
      permalink: null,
      caption: null,
      mediaType: null,
      mediaUrl: null,
      storagePath: null,
      mimeType: null,
      sizeBytes: null,
      publishedAt: null,
      transcript: null,
      visualNotes: null,
      extractedText: null,
      contentHash: null,
      status: "pending",
      coverage: "unknown",
      error: null,
      attempts: 0,
      techniquesCreated: 0,
      metadata: {},
      submissionId: null,
      createdAt: timestamp,
      updatedAt: timestamp,
      processedAt: null,
      ...extra,
    };
  }

  async enqueueItem(itemId: string): Promise<void> {
    const item = await this.deps.repos.training.getItem(itemId);
    if (!item) return;
    await this.deps.repos.training.updateItem({ ...item, status: "queued", error: null, updatedAt: this.now().toISOString() });
    await this.deps.queue.enqueue("process_item", { itemId }, { dedupeKey: `process_item:${itemId}` });
  }

  /** Adds whatever was pasted: an account, or a single post/reel. */
  async addInstagram(
    raw: string,
    options: { label?: string; allowMediaDownload?: boolean; caption?: string; transcript?: string } = {},
    context?: TeachContext
  ): Promise<AddResult> {
    const parsed = parseInstagramInput(raw);
    if (parsed.kind === "invalid") return { ok: false, message: parsed.reason };

    if (parsed.kind === "account") {
      const existing = await this.deps.repos.training.findInstagramAccount(parsed.username);
      if (existing) return { ok: true, duplicate: true, sourceId: existing.id, message: `@${parsed.username} is already a training source.` };
      const source = this.newSource("instagram_account", options.label?.trim() || `@${parsed.username}`, {
        ...contextFields(context),
        url: parsed.url,
        instagramUsername: parsed.username,
        allowMediaDownload: Boolean(options.allowMediaDownload),
        status: this.deps.instagramConnected ? "pending" : "needs_connection",
        notes: this.deps.instagramConnected
          ? null
          : "Waiting for an Instagram professional account to be connected. Until then, add this account's posts by URL with their caption or transcript.",
      });
      await this.deps.repos.training.createSource(source);
      if (this.deps.instagramConnected) {
        await this.deps.queue.enqueue("sync_instagram_source", { sourceId: source.id }, { dedupeKey: `sync:${source.id}` });
      }
      await logSalesActivity(this.deps.repos.activity, "owner", "source_added", `Added Instagram account @${parsed.username}.`, {
        subjectType: "source",
        subjectId: source.id,
        now: this.now,
      });
      return {
        ok: true,
        sourceId: source.id,
        message: this.deps.instagramConnected
          ? `Added @${parsed.username}. Its public posts will be checked now and daily.`
          : `Added @${parsed.username}. Connect your Instagram professional account to sync it automatically.`,
      };
    }

    // A single post or reel.
    const dedupeKey = `ig:${parsed.shortcode}`;
    const existingItem = await this.deps.repos.training.getItemByDedupeKey(dedupeKey);
    if (existingItem) {
      const hasNewText = Boolean(options.caption?.trim() || options.transcript?.trim());
      if (hasNewText && existingItem.status !== "processed") {
        return this.supplyItemText(existingItem.id, { caption: options.caption, transcript: options.transcript });
      }
      return { ok: true, duplicate: true, sourceId: existingItem.sourceId, itemId: existingItem.id, message: "That post is already in training." };
    }

    const source = this.newSource("instagram_post", options.label?.trim() || (parsed.username ? `@${parsed.username} ${parsed.postType}` : `Instagram ${parsed.postType}`), {
      ...contextFields(context),
      url: parsed.url,
      instagramUsername: parsed.username,
      status: "active",
    });
    await this.deps.repos.training.createSource(source);

    const caption = options.caption?.trim() || null;
    const transcript = options.transcript?.trim() || null;
    const coverage: TrainingCoverage = transcript ? (caption ? "caption_and_transcript" : "transcript") : caption ? "caption_only" : "unknown";
    const item = this.newItem(source.id, dedupeKey, parsed.postType === "post" ? "post" : "reel", {
      externalId: parsed.shortcode,
      permalink: parsed.url,
      caption,
      transcript,
      coverage,
      status: caption || transcript ? "pending" : "needs_input",
      error:
        caption || transcript
          ? null
          : "Instagram does not let apps read another account's post from its URL. Paste the caption or a transcript, or upload the video.",
      metadata: { pastedByOwner: Boolean(caption || transcript), ...contextMetadata(context) },
      ...contextFields(context),
    });
    await this.deps.repos.training.insertItemIfNew(item);
    await this.deps.repos.training.refreshSourceCounters(source.id);
    if (item.status === "pending") await this.enqueueItem(item.id);
    return {
      ok: true,
      sourceId: source.id,
      itemId: item.id,
      message: item.status === "pending" ? "Post added and queued for learning." : "Post added. It needs its caption or transcript before it can be learned from.",
    };
  }

  /** Fills in the caption/transcript for an item that is waiting for it, and queues it. */
  async supplyItemText(itemId: string, text: { caption?: string; transcript?: string }): Promise<AddResult> {
    const item = await this.deps.repos.training.getItem(itemId);
    if (!item) return { ok: false, message: "That item no longer exists." };
    const caption = text.caption?.trim() || item.caption;
    const transcript = text.transcript?.trim() || item.transcript;
    if (!caption && !transcript) return { ok: false, message: "Paste a caption or a transcript." };
    const coverage: TrainingCoverage = transcript ? (caption ? "caption_and_transcript" : "transcript") : "caption_only";
    await this.deps.repos.training.updateItem({
      ...item,
      caption,
      transcript,
      coverage,
      status: "pending",
      error: null,
      metadata: { ...item.metadata, pastedByOwner: true },
      updatedAt: this.now().toISOString(),
    });
    await this.enqueueItem(item.id);
    return { ok: true, sourceId: item.sourceId, itemId: item.id, message: "Text saved and queued for learning." };
  }

  private async sharedSource(kind: TrainingSourceKind, label: string): Promise<TrainingSource> {
    const existing = (await this.deps.repos.training.listSources({ kind })).find((s) => s.label === label);
    if (existing) return existing;
    const source = this.newSource(kind, label, { status: "active" });
    return this.deps.repos.training.createSource(source);
  }

  /** Sales advice typed in by the owner, for the Training Agent to structure. */
  async addNote(input: { title?: string; text: string; url?: string }, context?: TeachContext): Promise<AddResult> {
    const text = input.text.trim();
    if (text.length < 20) return { ok: false, message: "Write at least a sentence or two of advice." };
    const kind: TrainingSourceKind = input.url ? "transcript" : "manual_note";
    const source = await this.sharedSource(kind, kind === "manual_note" ? "Notes entered by hand" : "Pasted transcripts");
    const dedupeKey = `text:${sha256(text)}`;
    const item = this.newItem(source.id, dedupeKey, kind === "manual_note" ? "note" : "transcript", {
      title: input.title?.trim() || null,
      permalink: input.url?.trim() || null,
      extractedText: kind === "manual_note" ? text : null,
      transcript: kind === "transcript" ? text : null,
      coverage: kind === "manual_note" ? "manual_text" : "transcript",
      ...contextFields(context),
    });
    const inserted = await this.deps.repos.training.insertItemIfNew(item);
    if (!inserted) {
      const existing = await this.deps.repos.training.getItemByDedupeKey(dedupeKey);
      return { ok: true, duplicate: true, sourceId: source.id, itemId: existing?.id, message: "That exact text has already been added." };
    }
    await this.deps.repos.training.refreshSourceCounters(source.id);
    await this.enqueueItem(item.id);
    return { ok: true, sourceId: source.id, itemId: item.id, message: "Added and queued for learning." };
  }

  /**
   * A file uploaded through the server (small files) — stored, classified,
   * deduplicated by its bytes, and queued.
   */
  async addUpload(
    input: { filename: string; mimeType: string; data: Uint8Array; title?: string; transcript?: string },
    context?: TeachContext
  ): Promise<AddResult> {
    if (input.data.byteLength === 0) return { ok: false, message: "That file is empty." };
    if (input.data.byteLength > MAX_UPLOAD_BYTES) return { ok: false, message: "That file is over 200 MB." };
    const kind = classifyUpload(input.filename, input.mimeType);
    if (kind === "unsupported") {
      return { ok: false, message: "That file type is not supported. Use video, audio, images, PDF, Word (.docx), text, or subtitles (.vtt/.srt)." };
    }
    const digest = sha256(Buffer.from(input.data).toString("base64"));
    const dedupeKey = `file:${digest}`;
    const existing = await this.deps.repos.training.getItemByDedupeKey(dedupeKey);
    if (existing) return { ok: true, duplicate: true, sourceId: existing.sourceId, itemId: existing.id, message: "That file has already been uploaded." };

    const text = extractUploadText(kind, input.data, input.filename);
    const needsStorage = text === null; // media and PDFs are read from storage by the worker
    if (needsStorage && !this.deps.fileStore) {
      return {
        ok: false,
        message:
          "File storage is not configured on this deployment, so videos, images and PDFs cannot be kept. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY, or paste the transcript or text instead.",
      };
    }

    const source = this.newSource(sourceKindForUpload(kind), input.title?.trim() || input.filename, { status: "active", ...contextFields(context) });
    await this.deps.repos.training.createSource(source);
    let storagePath: string | null = null;
    if (needsStorage) {
      storagePath = `uploads/${source.id}/${input.filename}`;
      await this.deps.fileStore!.put(storagePath, input.data, input.mimeType);
    }
    const transcript = input.transcript?.trim() || (kind === "subtitle" ? text : null);
    const item = this.newItem(source.id, dedupeKey, itemKindForUpload(kind), {
      title: input.title?.trim() || input.filename,
      storagePath,
      mimeType: input.mimeType || null,
      sizeBytes: input.data.byteLength,
      extractedText: kind === "subtitle" ? null : text,
      transcript,
      coverage: transcript ? "transcript" : text ? "document_text" : "unknown",
      metadata: { filename: input.filename, uploadKind: kind, ...contextMetadata(context) },
      ...contextFields(context),
    });
    await this.deps.repos.training.insertItemIfNew(item);
    await this.deps.repos.training.refreshSourceCounters(source.id);
    await this.enqueueItem(item.id);
    await logSalesActivity(this.deps.repos.activity, "owner", "upload_added", `Uploaded ${input.filename}.`, {
      subjectType: "item",
      subjectId: item.id,
      now: this.now,
    });
    return { ok: true, sourceId: source.id, itemId: item.id, message: `${input.filename} uploaded and queued.` };
  }

  /**
   * A large file the browser already put in Supabase Storage via a signed URL.
   * Its bytes are hashed by the worker when it downloads them; duplicates are
   * caught there by content hash.
   */
  async registerStoredUpload(
    input: { path: string; filename: string; mimeType: string; sizeBytes: number; title?: string },
    context?: TeachContext
  ): Promise<AddResult> {
    if (!input.path.startsWith("uploads/") || input.path.includes("..")) return { ok: false, message: "Unexpected upload location." };
    const kind = classifyUpload(input.filename, input.mimeType);
    if (kind === "unsupported") return { ok: false, message: "That file type is not supported." };
    const source = this.newSource(sourceKindForUpload(kind), input.title?.trim() || input.filename, { status: "active", ...contextFields(context) });
    await this.deps.repos.training.createSource(source);
    const item = this.newItem(source.id, `stored:${input.path}`, itemKindForUpload(kind), {
      title: input.title?.trim() || input.filename,
      storagePath: input.path,
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
      metadata: { filename: input.filename, uploadKind: kind, ...contextMetadata(context) },
      ...contextFields(context),
    });
    const inserted = await this.deps.repos.training.insertItemIfNew(item);
    if (!inserted) return { ok: true, duplicate: true, sourceId: source.id, message: "That upload is already registered." };
    await this.deps.repos.training.refreshSourceCounters(source.id);
    await this.enqueueItem(item.id);
    return { ok: true, sourceId: source.id, itemId: item.id, message: `${input.filename} uploaded and queued.` };
  }

  /**
   * A web page, article or video link. Only recorded and queued here; the
   * worker reads it (see teach/linkFetch.ts) so the owner never waits on a
   * slow site.
   */
  async addLink(
    input: { url: string; dedupeKey: string; label: string; sourceKind: "web_page" | "video_link"; itemKind: "article" | "video_link"; fetch: "web" | "youtube" | "tiktok"; videoId?: string | null },
    context?: TeachContext
  ): Promise<AddResult> {
    const existing = await this.deps.repos.training.getItemByDedupeKey(input.dedupeKey);
    if (existing) {
      if (existing.status === "failed") await this.enqueueItem(existing.id);
      return {
        ok: true,
        duplicate: true,
        sourceId: existing.sourceId,
        itemId: existing.id,
        message: existing.status === "failed" ? "That link was tried before and failed; trying it again." : "That link has already been added.",
      };
    }
    const source = this.newSource(input.sourceKind, input.label, { url: input.url, status: "active", ...contextFields(context) });
    await this.deps.repos.training.createSource(source);
    const item = this.newItem(source.id, input.dedupeKey, input.itemKind, {
      title: input.label,
      permalink: input.url,
      externalId: input.videoId ?? null,
      metadata: { fetch: input.fetch, ...(input.videoId ? { videoId: input.videoId } : {}), ...contextMetadata(context) },
      ...contextFields(context),
    });
    const inserted = await this.deps.repos.training.insertItemIfNew(item);
    if (!inserted) return { ok: true, duplicate: true, sourceId: source.id, message: "That link has already been added." };
    await this.deps.repos.training.refreshSourceCounters(source.id);
    await this.enqueueItem(item.id);
    return { ok: true, sourceId: source.id, itemId: item.id, message: "Link added and queued." };
  }

  /** A YouTube channel: its recent uploads are listed by the worker (needs YOUTUBE_API_KEY). */
  async addYoutubeChannel(input: { url: string; handle: string | null; channelId: string | null }, context?: TeachContext): Promise<AddResult & { queued?: boolean }> {
    const key = (input.channelId ?? input.handle ?? input.url).toLowerCase();
    const existing = (await this.deps.repos.training.listSources({ kind: "youtube_channel" })).find(
      (s) => (s.notes ?? "").toLowerCase() === key || s.url === input.url
    );
    if (existing) return { ok: true, duplicate: true, sourceId: existing.id, message: "That channel is already a training source." };
    const source = this.newSource("youtube_channel", input.handle ? `@${input.handle} on YouTube` : "YouTube channel", {
      url: input.url,
      status: "pending",
      notes: key,
      ...contextFields(context),
    });
    await this.deps.repos.training.createSource(source);
    await this.deps.queue.enqueue("discover_channel", { sourceId: source.id }, { dedupeKey: `discover:${source.id}` });
    return { ok: true, sourceId: source.id, queued: true, message: "Channel added; its recent videos will be listed." };
  }

  /** One video found while listing a channel. Its public description is already known. */
  async ingestChannelVideo(
    source: TrainingSource,
    video: { videoId: string; title: string | null; description: string | null; publishedAt: string | null },
    ownerNote: string | null
  ): Promise<{ created: boolean; itemId: string | null }> {
    const dedupeKey = `yt:${video.videoId}`;
    if (await this.deps.repos.training.getItemByDedupeKey(dedupeKey)) return { created: false, itemId: null };
    const url = `https://www.youtube.com/watch?v=${video.videoId}`;
    const description = (video.description ?? "").trim();
    const readable = description.length >= 200;
    const item = this.newItem(source.id, dedupeKey, "video_link", {
      title: video.title ?? "YouTube video",
      permalink: url,
      externalId: video.videoId,
      publishedAt: video.publishedAt,
      metadata: { fetch: "youtube", videoId: video.videoId, fetched: true, ...(ownerNote ? { ownerNote } : {}) },
      submissionId: source.submissionId,
      ...(readable
        ? { caption: description, coverage: "description_only" as const }
        : {
            status: "needs_input" as const,
            error:
              "YouTube does not let apps read what is said in a video, and this one's public description is too short to learn from. Paste the transcript (YouTube: … → Show transcript) to include it.",
          }),
    });
    const inserted = await this.deps.repos.training.insertItemIfNew(item);
    if (!inserted) return { created: false, itemId: null };
    if (readable) await this.enqueueItem(item.id);
    return { created: true, itemId: item.id };
  }

  async setEnabled(sourceId: string, enabled: boolean): Promise<void> {
    const source = await this.deps.repos.training.getSource(sourceId);
    if (!source) return;
    await this.deps.repos.training.updateSource({ ...source, enabled, updatedAt: this.now().toISOString() });
    await logSalesActivity(this.deps.repos.activity, "owner", enabled ? "source_enabled" : "source_disabled", `${enabled ? "Enabled" : "Disabled"} ${source.label}.`, {
      subjectType: "source",
      subjectId: sourceId,
      now: this.now,
    });
  }

  async setAllowMediaDownload(sourceId: string, allow: boolean): Promise<void> {
    const source = await this.deps.repos.training.getSource(sourceId);
    if (!source) return;
    await this.deps.repos.training.updateSource({ ...source, allowMediaDownload: allow, updatedAt: this.now().toISOString() });
  }

  async deleteSource(sourceId: string): Promise<void> {
    const source = await this.deps.repos.training.getSource(sourceId);
    if (!source) return;
    const items = await this.deps.repos.training.listItems({ sourceId, limit: 1000 });
    if (this.deps.fileStore) {
      for (const item of items) {
        if (item.storagePath) await this.deps.fileStore.delete(item.storagePath).catch(() => undefined);
      }
    }
    await this.deps.repos.training.deleteSource(sourceId);
    await logSalesActivity(this.deps.repos.activity, "owner", "source_deleted", `Removed ${source.label} (techniques already learned were kept).`, {
      subjectType: "source",
      subjectId: sourceId,
      now: this.now,
    });
  }

  /**
   * "Sync now": checks an Instagram account immediately, or re-queues items
   * of a manual source that failed or never ran.
   */
  async requestSync(sourceId: string): Promise<AddResult> {
    const source = await this.deps.repos.training.getSource(sourceId);
    if (!source) return { ok: false, message: "That source no longer exists." };
    if (!source.enabled) return { ok: false, message: "That source is disabled. Enable it first." };
    if (source.kind === "instagram_account") {
      if (!this.deps.instagramConnected) {
        return { ok: false, message: "Connect your Instagram professional account first. Until then, add posts by URL with their caption." };
      }
      await this.deps.queue.enqueue("sync_instagram_source", { sourceId }, { dedupeKey: `sync:${sourceId}`, priority: 5 });
      return { ok: true, sourceId, message: `Checking ${source.label} now.` };
    }
    const retryable = (await this.deps.repos.training.listItems({ sourceId, limit: 500 })).filter(
      (i) => i.status === "failed" || i.status === "pending"
    );
    for (const item of retryable) await this.enqueueItem(item.id);
    return { ok: true, sourceId, message: retryable.length ? `Re-queued ${retryable.length} item(s).` : "Nothing to re-process." };
  }

  async syncAllInstagram(): Promise<number> {
    if (!this.deps.instagramConnected) return 0;
    const sources = await this.deps.repos.training.listSources({ kind: "instagram_account", enabled: true });
    for (const source of sources) {
      await this.deps.queue.enqueue("sync_instagram_source", { sourceId: source.id }, { dedupeKey: `sync:${source.id}` });
    }
    return sources.length;
  }

  /**
   * Records one post found by an Instagram sync. Returns false when it was
   * already known (by shortcode — the same post added by URL counts).
   */
  async ingestDiscoveredMedia(
    source: TrainingSource,
    media: { id: string; shortcode: string | null; caption: string | null; mediaType: string; mediaProductType: string | null; permalink: string | null; timestamp: string | null; mediaUrl: string | null }
  ): Promise<{ created: boolean; itemId: string | null }> {
    const dedupeKey = media.shortcode ? `ig:${media.shortcode}` : `igid:${media.id}`;
    if (await this.deps.repos.training.getItemByDedupeKey(dedupeKey)) return { created: false, itemId: null };
    const isVideo = media.mediaType === "VIDEO" || media.mediaProductType === "REELS";
    const caption = media.caption?.trim() || null;
    const canTranscribe = isVideo && Boolean(media.mediaUrl) && source.allowMediaDownload;
    const processable = Boolean(caption) || canTranscribe;
    const item = this.newItem(source.id, dedupeKey, isVideo ? "reel" : "post", {
      externalId: media.id,
      title: caption ? caption.split("\n")[0].slice(0, 90) : `@${source.instagramUsername ?? ""} ${isVideo ? "reel" : "post"}`,
      permalink: media.permalink,
      caption,
      mediaType: media.mediaType,
      // Only video URLs are kept: they are what transcription needs. They expire
      // within days; a later sync refreshes nothing already learned.
      mediaUrl: isVideo ? media.mediaUrl : null,
      publishedAt: media.timestamp,
      coverage: caption ? "caption_only" : "unknown",
      status: processable ? "pending" : "needs_input",
      error: processable
        ? null
        : isVideo && !media.mediaUrl
          ? "Instagram returned no caption and no downloadable video for this post. Paste a transcript or upload the video."
          : isVideo
            ? "No caption. Allow media downloads on this source to transcribe it, or paste a transcript."
            : "Instagram returned no caption for this post. Paste what it says, or upload a screenshot.",
      metadata: { mediaProductType: media.mediaProductType, fromSync: true },
      submissionId: source.submissionId,
    });
    const inserted = await this.deps.repos.training.insertItemIfNew(item);
    if (!inserted) return { created: false, itemId: null };
    if (processable) await this.enqueueItem(item.id);
    return { created: true, itemId: item.id };
  }

  /** After an account is connected, sources that were waiting for it start syncing. */
  async onInstagramConnected(): Promise<number> {
    const waiting = await this.deps.repos.training.listSources({ kind: "instagram_account" });
    let queued = 0;
    for (const source of waiting) {
      if (source.status === "needs_connection") {
        await this.deps.repos.training.updateSource({ ...source, status: "pending", notes: null, updatedAt: this.now().toISOString() });
      }
      if (source.enabled) {
        await this.deps.queue.enqueue("sync_instagram_source", { sourceId: source.id }, { dedupeKey: `sync:${source.id}` });
        queued += 1;
      }
    }
    return queued;
  }

  async reprocessItem(itemId: string): Promise<void> {
    await this.enqueueItem(itemId);
  }
}
