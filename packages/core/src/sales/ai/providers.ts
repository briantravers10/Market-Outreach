import { fetchJsonTransport, type JsonTransport } from "./llm";

/**
 * Embeddings and speech-to-text.
 *
 * Anthropic has no embeddings or transcription endpoint, so both use OpenAI
 * when OPENAI_API_KEY is set. Neither is required: without embeddings the
 * knowledge base is searched lexically (and says so); without transcription
 * an uploaded video waits for a pasted transcript instead.
 */

export interface Embedder {
  readonly model: string;
  embed(texts: string[]): Promise<{ vectors: number[][]; tokens: number }>;
}

export const DEFAULT_EMBEDDING_MODEL = "text-embedding-3-small";

export class OpenAiEmbedder implements Embedder {
  constructor(
    private readonly apiKey: string,
    readonly model: string = DEFAULT_EMBEDDING_MODEL,
    private readonly transport: JsonTransport = fetchJsonTransport
  ) {}

  async embed(texts: string[]): Promise<{ vectors: number[][]; tokens: number }> {
    if (texts.length === 0) return { vectors: [], tokens: 0 };
    const response = await this.transport("https://api.openai.com/v1/embeddings", {
      method: "POST",
      headers: { authorization: `Bearer ${this.apiKey}`, "content-type": "application/json" },
      // 8k-token input limit per string; techniques are far shorter, but a
      // runaway document should be truncated here rather than rejected.
      body: JSON.stringify({ model: this.model, input: texts.map((t) => t.slice(0, 24000)) }),
    });
    const raw = await response.text();
    if (!response.ok) throw new Error(`OpenAI embeddings failed (HTTP ${response.status}): ${raw.slice(0, 300)}`);
    const parsed = JSON.parse(raw) as { data: Array<{ embedding: number[]; index: number }>; usage?: { total_tokens?: number } };
    const vectors = [...parsed.data].sort((a, b) => a.index - b.index).map((d) => d.embedding);
    return { vectors, tokens: parsed.usage?.total_tokens ?? 0 };
  }
}

export interface TranscriptionResult {
  text: string;
  durationSeconds: number | null;
}

export interface Transcriber {
  readonly model: string;
  /** Hard limit of the provider, checked before upload so a large file fails with a reason. */
  readonly maxBytes: number;
  transcribe(file: { data: Uint8Array; filename: string; mimeType: string }): Promise<TranscriptionResult>;
}

export const DEFAULT_TRANSCRIPTION_MODEL = "whisper-1";

/** Formats the OpenAI transcription endpoint accepts. QuickTime (.mov) is not one of them. */
export const TRANSCRIBABLE_MIME_TYPES = [
  "audio/mpeg",
  "audio/mp3",
  "audio/mp4",
  "audio/m4a",
  "audio/x-m4a",
  "audio/wav",
  "audio/x-wav",
  "audio/webm",
  "audio/ogg",
  "video/mp4",
  "video/mpeg",
  "video/webm",
];

export type MultipartTransport = (url: string, init: { method: string; headers: Record<string, string>; body: FormData }) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

const fetchMultipart: MultipartTransport = async (url, init) => {
  const response = await fetch(url, init);
  return { ok: response.ok, status: response.status, text: () => response.text() };
};

export class OpenAiTranscriber implements Transcriber {
  readonly maxBytes = 25 * 1024 * 1024;

  constructor(
    private readonly apiKey: string,
    readonly model: string = DEFAULT_TRANSCRIPTION_MODEL,
    private readonly transport: MultipartTransport = fetchMultipart
  ) {}

  async transcribe(file: { data: Uint8Array; filename: string; mimeType: string }): Promise<TranscriptionResult> {
    if (file.data.byteLength > this.maxBytes) {
      throw new Error(
        `This file is ${(file.data.byteLength / 1024 / 1024).toFixed(1)} MB; the transcription service accepts at most 25 MB. ` +
          "Export the audio only (an .m4a or .mp3 of the same clip is usually a tenth of the size) or paste a transcript."
      );
    }
    const form = new FormData();
    form.append("file", new Blob([Buffer.from(file.data)], { type: file.mimeType }), file.filename);
    form.append("model", this.model);
    // whisper-1 reports the clip's duration with verbose_json, which is what
    // transcription is billed on — so the cost recorded is measured, not guessed.
    form.append("response_format", this.model === "whisper-1" ? "verbose_json" : "json");
    const response = await this.transport("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST",
      headers: { authorization: `Bearer ${this.apiKey}` },
      body: form,
    });
    const raw = await response.text();
    if (!response.ok) throw new Error(`Transcription failed (HTTP ${response.status}): ${raw.slice(0, 300)}`);
    const parsed = JSON.parse(raw) as { text?: string; duration?: number };
    return { text: (parsed.text ?? "").trim(), durationSeconds: typeof parsed.duration === "number" ? parsed.duration : null };
  }
}

export function selectEmbedder(env: Record<string, string | undefined> = process.env): Embedder | null {
  if ((env.SALES_EMBEDDINGS ?? "").trim().toLowerCase() === "off") return null;
  const key = env.OPENAI_API_KEY?.trim();
  if (!key) return null;
  return new OpenAiEmbedder(key, env.SALES_EMBEDDING_MODEL?.trim() || DEFAULT_EMBEDDING_MODEL);
}

export function selectTranscriber(env: Record<string, string | undefined> = process.env): Transcriber | null {
  const key = env.OPENAI_API_KEY?.trim();
  if (!key) return null;
  return new OpenAiTranscriber(key, env.SALES_TRANSCRIPTION_MODEL?.trim() || DEFAULT_TRANSCRIPTION_MODEL);
}
