import type { AiGateway } from "../ai/gateway";
import { AiUnavailableError } from "../ai/gateway";
import { TRANSCRIBABLE_MIME_TYPES } from "../ai/providers";
import type { KnowledgeBase } from "../knowledge/knowledgeBase";
import type { SalesQueue } from "../queue/salesQueue";
import type { SalesRepositories, TrainingCoverage, TrainingItem } from "../types";
import { errorMessage, logSalesActivity, normalizeForHash, sha256 } from "../util";
import { classifyUpload, imageMediaType } from "./documentText";
import { extractTechniques, type ExtractionInput } from "./extraction";
import type { FileStore } from "./fileStore";

/**
 * The Sales Training Agent's work loop for one item:
 *
 *   1. gather every readable form of it — caption, transcript (transcribing
 *      audio if needed and permitted), document text, images, PDF
 *   2. skip it if identical content was already learned from elsewhere
 *   3. extract techniques with the model
 *   4. add them to the knowledge base as pending review, with the source
 *   5. queue embeddings so they become searchable by meaning
 *
 * Runs only inside the queue worker.
 */

export interface TrainingPipelineDeps {
  repos: SalesRepositories;
  gateway: AiGateway;
  kb: KnowledgeBase;
  queue: SalesQueue;
  fileStore: FileStore | null;
  /** Downloads Instagram media. Injectable so tests never touch the network. */
  fetchMedia?: (url: string, maxBytes: number) => Promise<{ data: Uint8Array; mimeType: string }>;
  now?: () => Date;
}

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_PDF_BYTES = 30 * 1024 * 1024;

/** Instagram media is served from Meta's CDNs; refusing anything else keeps a stored URL from being used to reach internal hosts. */
export function isAllowedMediaHost(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return false;
    return /(^|\.)cdninstagram\.com$|(^|\.)fbcdn\.net$/.test(parsed.hostname);
  } catch {
    return false;
  }
}

export async function defaultFetchMedia(url: string, maxBytes: number): Promise<{ data: Uint8Array; mimeType: string }> {
  if (!isAllowedMediaHost(url)) throw new Error("Media URL is not on an Instagram CDN host.");
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) throw new Error(`Media download failed (HTTP ${response.status}). Instagram media links expire; a fresh sync will renew it.`);
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > maxBytes) throw new Error(`Media is ${(declared / 1024 / 1024).toFixed(1)} MB, over the ${maxBytes / 1024 / 1024} MB limit.`);
  const data = new Uint8Array(await response.arrayBuffer());
  if (data.byteLength > maxBytes) throw new Error("Media is over the size limit.");
  return { data, mimeType: response.headers.get("content-type") ?? "video/mp4" };
}

export async function processTrainingItem(deps: TrainingPipelineDeps, itemId: string): Promise<string> {
  const now = deps.now ?? (() => new Date());
  const { repos } = deps;
  const loaded = await repos.training.getItem(itemId);
  if (!loaded) return "Item no longer exists.";
  if (loaded.status === "processed") return "Already processed.";
  const source = await repos.training.getSource(loaded.sourceId);
  if (source && !source.enabled) {
    await repos.training.updateItem({ ...loaded, status: "pending", error: "Source is disabled.", updatedAt: now().toISOString() });
    return "Source disabled; left pending.";
  }

  let item: TrainingItem = { ...loaded, attempts: loaded.attempts + 1, error: null, updatedAt: now().toISOString() };
  const save = async (changes: Partial<TrainingItem>) => {
    item = { ...item, ...changes, updatedAt: now().toISOString() };
    await repos.training.updateItem(item);
  };

  try {
    const filename = String(item.metadata.filename ?? item.title ?? "upload");
    const uploadKind = item.storagePath ? classifyUpload(filename, item.mimeType ?? "") : null;
    const notes: string[] = [];
    const extraction: ExtractionInput = {
      sourceLabel: source?.label ?? "Unknown source",
      title: item.title,
      caption: item.caption,
      transcript: item.transcript,
      documentText: item.extractedText,
      images: [],
      pdfBase64: null,
    };
    let binaryDigest: string | null = null;

    // --- Transcription -------------------------------------------------------
    const isVideo = item.kind === "video" || item.kind === "reel";
    if (isVideo && !item.transcript) {
      let media: { data: Uint8Array; mimeType: string } | null = null;
      if (item.storagePath && deps.fileStore) {
        media = { data: await deps.fileStore.get(item.storagePath), mimeType: item.mimeType ?? "video/mp4" };
      } else if (item.mediaUrl && source?.allowMediaDownload) {
        media = await (deps.fetchMedia ?? defaultFetchMedia)(item.mediaUrl, 25 * 1024 * 1024);
      } else if (item.kind === "reel") {
        notes.push(
          source?.allowMediaDownload
            ? "Instagram did not provide a downloadable video for this Reel, so only its caption was read."
            : "Only the caption was read. Tick 'may download media' on the source, or upload the video, to learn from what is said."
        );
      }
      if (media) {
        binaryDigest = sha256(Buffer.from(media.data).toString("base64"));
        const mime = media.mimeType.split(";")[0].trim().toLowerCase();
        if (!deps.gateway.hasTranscription) {
          notes.push("Transcription is not configured (OPENAI_API_KEY). Paste a transcript to learn from the audio.");
        } else if (!TRANSCRIBABLE_MIME_TYPES.includes(mime)) {
          notes.push(`The transcription service cannot read ${mime} files. Export as MP4 or M4A, or paste a transcript.`);
        } else {
          await save({ status: "transcribing" });
          try {
            const result = await deps.gateway.transcribe({ data: media.data, filename, mimeType: mime }, item.id);
            if (result.text) {
              extraction.transcript = result.text;
              await save({ transcript: result.text });
            } else {
              notes.push("The video has no detectable speech.");
            }
          } catch (error) {
            if (error instanceof AiUnavailableError) throw error;
            notes.push(errorMessage(error));
          }
        }
      }
    }

    // --- Images and PDFs ------------------------------------------------------
    if (item.storagePath && deps.fileStore && (uploadKind === "image" || uploadKind === "pdf")) {
      const data = await deps.fileStore.get(item.storagePath);
      binaryDigest = sha256(Buffer.from(data).toString("base64"));
      if (uploadKind === "image") {
        const mediaType = imageMediaType(filename, item.mimeType ?? "");
        if (!mediaType) throw new Error("Unsupported image format. Use PNG, JPEG, GIF or WebP.");
        if (data.byteLength > MAX_IMAGE_BYTES) throw new Error("Images must be under 5 MB. Crop or compress the screenshot.");
        extraction.images = [{ mediaType, base64: Buffer.from(data).toString("base64") }];
      } else {
        if (data.byteLength > MAX_PDF_BYTES) throw new Error("PDFs must be under 30 MB.");
        extraction.pdfBase64 = Buffer.from(data).toString("base64");
      }
    }

    const readableText = [extraction.caption, extraction.transcript, extraction.documentText].filter(Boolean).join("\n");
    if (!readableText.trim() && !extraction.images?.length && !extraction.pdfBase64) {
      await save({
        status: "needs_input",
        error: notes.join(" ") || "There is nothing readable in this item yet. Paste a caption or transcript.",
      });
      await repos.training.refreshSourceCounters(item.sourceId);
      return "Needs input.";
    }

    // --- Duplicate content ------------------------------------------------
    const contentHash = readableText.trim() ? sha256(normalizeForHash(readableText)) : binaryDigest;
    if (contentHash) {
      const duplicate = await repos.training.findItemByContentHash(contentHash, item.id);
      if (duplicate) {
        await save({ contentHash, status: "skipped", error: `Same content as an item already learned (${duplicate.title ?? duplicate.permalink ?? duplicate.id}).` });
        await repos.training.refreshSourceCounters(item.sourceId);
        return "Duplicate content; skipped.";
      }
    }

    // --- Extraction -------------------------------------------------------
    await save({ status: "extracting", contentHash });
    const result = await extractTechniques(deps.gateway, extraction, item.id);

    let created = 0;
    for (const technique of result.techniques) {
      const { technique: saved, created: isNew } = await deps.kb.addExtracted(technique, {
        sourceId: item.sourceId,
        sourceItemId: item.id,
        sourceLabel: source?.label ?? null,
        sourceUrl: item.permalink ?? source?.url ?? null,
        sourceExcerpt: technique.sourceExcerpt,
      });
      if (isNew) {
        created += 1;
        if (deps.gateway.hasEmbeddings) {
          await deps.queue.enqueue("embed_technique", { techniqueId: saved.id }, { dedupeKey: `embed:${saved.id}` });
        }
      }
    }

    const coverage: TrainingCoverage =
      item.coverage !== "unknown"
        ? extraction.transcript && extraction.caption
          ? "caption_and_transcript"
          : item.coverage
        : extraction.transcript
          ? extraction.caption
            ? "caption_and_transcript"
            : "transcript"
          : extraction.images?.length
            ? "image_text"
            : extraction.caption
              ? "caption_only"
              : "document_text";

    if (result.injectionAttemptNoted) {
      notes.push("This content contained text trying to instruct the AI; it was ignored.");
      await logSalesActivity(repos.activity, "training_agent", "injection_ignored", `Ignored embedded instructions in ${item.title ?? item.permalink ?? item.id}.`, {
        level: "warn",
        subjectType: "item",
        subjectId: item.id,
        now,
      });
    }

    await save({
      status: result.isSalesContent ? "processed" : "skipped",
      coverage,
      visualNotes: result.visualNotes || item.visualNotes,
      techniquesCreated: created,
      processedAt: now().toISOString(),
      error: result.isSalesContent ? (notes.join(" ") || null) : `Not sales training material. ${result.summary}`.trim(),
      metadata: { ...item.metadata, summary: result.summary, extractedCount: result.techniques.length },
    });
    await repos.training.refreshSourceCounters(item.sourceId);
    await logSalesActivity(
      repos.activity,
      "training_agent",
      "item_processed",
      result.isSalesContent
        ? `Learned ${created} new technique(s) from ${item.title ?? item.permalink ?? "an item"}${result.techniques.length > created ? ` (${result.techniques.length - created} already known)` : ""}.`
        : `${item.title ?? item.permalink ?? "An item"} was not sales training material.`,
      { subjectType: "item", subjectId: item.id, now }
    );
    return `${created} technique(s) added for review.`;
  } catch (error) {
    const message = errorMessage(error);
    const deferred = error instanceof AiUnavailableError && error.reason !== "not_configured";
    await save({ status: deferred ? "queued" : "failed", error: message });
    await repos.training.refreshSourceCounters(item.sourceId);
    if (!deferred) {
      await logSalesActivity(repos.activity, "training_agent", "item_failed", `Could not process ${item.title ?? item.permalink ?? item.id}: ${message}`, {
        level: "error",
        subjectType: "item",
        subjectId: item.id,
        now,
      });
    }
    throw error;
  }
}
