import { randomUUID } from "node:crypto";
import type { SettingsRepository } from "../../spend/types";
import type { AiUsageRepository } from "../types";
import type { LlmClient, LlmJsonRequest, LlmJsonResult } from "./llm";
import type { Embedder, Transcriber, TranscriptionResult } from "./providers";

/**
 * Every paid AI call goes through here.
 *
 * Two limits, both set by the owner from the dashboard:
 *
 *   Monthly spending cap  sales_ai_monthly_cap_minor (cents). ZERO IS THE
 *                         DEFAULT and means no paid AI calls at all — the same
 *                         rule the paid search cap follows, so forgetting to
 *                         set a cap can never cost money.
 *   Hourly call limit     sales_ai_hourly_call_limit. Stops a runaway loop or a
 *                         flood of inbound messages from burning the month's
 *                         budget in an afternoon.
 *
 * Costs are estimates from published per-token prices and are labelled as
 * such. The cap is checked before each call, so one call can overshoot it by
 * at most that call's own cost.
 */

export const AI_MONTHLY_CAP_KEY = "sales_ai_monthly_cap_minor";
export const AI_HOURLY_LIMIT_KEY = "sales_ai_hourly_call_limit";
export const DEFAULT_HOURLY_CALL_LIMIT = 120;

/** USD per million tokens. Update when providers change prices; unknown models are costed at the highest rate here. */
const TOKEN_PRICES: Record<string, { input: number; output: number }> = {
  "claude-fable-5-2": { input: 8, output: 40 },
  "claude-opus-5-5": { input: 4, output: 20 },
  "claude-opus-5": { input: 5, output: 25 },
  "claude-sonnet-5-5": { input: 2, output: 10 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
  "gpt-5": { input: 1.25, output: 10 },
  "gpt-5-mini": { input: 0.25, output: 2 },
  "text-embedding-3-small": { input: 0.02, output: 0 },
  "text-embedding-3-large": { input: 0.13, output: 0 },
};
const FALLBACK_PRICE = { input: 8, output: 40 };
/** USD per minute of audio. */
const TRANSCRIPTION_PER_MINUTE: Record<string, number> = { "whisper-1": 0.006, "gpt-4o-transcribe": 0.006, "gpt-4o-mini-transcribe": 0.003 };

export function estimateTokenCostMicros(model: string, inputTokens: number, outputTokens: number): number {
  const key = Object.keys(TOKEN_PRICES).find((k) => model === k || model.startsWith(`${k}-`));
  const price = key ? TOKEN_PRICES[key] : FALLBACK_PRICE;
  // $/MTok equals micro-dollars per token.
  return Math.ceil(inputTokens * price.input + outputTokens * price.output);
}

export function estimateTranscriptionCostMicros(model: string, seconds: number): number {
  const perMinute = TRANSCRIPTION_PER_MINUTE[model] ?? 0.006;
  // Integer micro-dollars per minute first, so 90 s of whisper is exactly 9000, not 9001 from float drift.
  return Math.ceil((seconds * Math.round(perMinute * 1_000_000)) / 60);
}

export class AiUnavailableError extends Error {
  constructor(message: string, readonly reason: "not_configured" | "budget" | "rate_limit") {
    super(message);
  }
}

export interface AiStatus {
  llmReady: boolean;
  llmDescription: string;
  embeddingsReady: boolean;
  embeddingModel: string | null;
  transcriptionReady: boolean;
  capMicros: number;
  spentThisMonthMicros: number;
  remainingMicros: number;
  callsLastHour: number;
  hourlyLimit: number;
  /** True when a paid call would be allowed right now. */
  canSpend: boolean;
  explanation: string;
}

export interface AiGatewayDeps {
  usage: AiUsageRepository;
  settings: SettingsRepository;
  llm: LlmClient | null;
  llmExplanation?: string;
  embedder: Embedder | null;
  transcriber: Transcriber | null;
  now?: () => Date;
}

function monthStart(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

export class AiGateway {
  private readonly now: () => Date;

  constructor(private readonly deps: AiGatewayDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  /** Why there is no model, in the owner's terms. */
  get llmExplanation(): string {
    return this.deps.llmExplanation ?? "No AI model is connected. Set ANTHROPIC_API_KEY (or SALES_AI_PROVIDER=openai with OPENAI_API_KEY).";
  }

  get llm(): LlmClient | null {
    return this.deps.llm;
  }

  get hasEmbeddings(): boolean {
    return this.deps.embedder !== null;
  }

  get embeddingModel(): string | null {
    return this.deps.embedder?.model ?? null;
  }

  get hasTranscription(): boolean {
    return this.deps.transcriber !== null;
  }

  async status(): Promise<AiStatus> {
    const now = this.now();
    const [capRaw, limitRaw, spent, calls] = await Promise.all([
      this.deps.settings.get(AI_MONTHLY_CAP_KEY),
      this.deps.settings.get(AI_HOURLY_LIMIT_KEY),
      this.deps.usage.spentSince(monthStart(now)),
      this.deps.usage.callsSince(new Date(now.getTime() - 3600_000).toISOString()),
    ]);
    const capMicros = (Number.parseInt(capRaw ?? "0", 10) || 0) * 10_000;
    const hourlyLimit = Number.parseInt(limitRaw ?? "", 10) || DEFAULT_HOURLY_CALL_LIMIT;
    const remainingMicros = Math.max(0, capMicros - spent);

    let explanation: string;
    let canSpend = true;
    if (capMicros === 0) {
      canSpend = false;
      explanation = "No AI spending cap is set, so no paid AI calls will run. Set a monthly AI budget under “What is connected” on the Sales Training page.";
    } else if (remainingMicros <= 0) {
      canSpend = false;
      explanation = "This month's AI spending cap has been reached. Raise it, or work resumes on the 1st.";
    } else if (calls >= hourlyLimit) {
      canSpend = false;
      explanation = `The hourly limit of ${hourlyLimit} AI calls has been reached. Work continues automatically within the hour.`;
    } else {
      explanation = "AI calls are within budget.";
    }

    return {
      llmReady: this.deps.llm !== null,
      llmDescription: this.deps.llm ? `${this.deps.llm.provider} · ${this.deps.llm.model}` : (this.deps.llmExplanation ?? "Not configured"),
      embeddingsReady: this.deps.embedder !== null,
      embeddingModel: this.deps.embedder?.model ?? null,
      transcriptionReady: this.deps.transcriber !== null,
      capMicros,
      spentThisMonthMicros: spent,
      remainingMicros,
      callsLastHour: calls,
      hourlyLimit,
      canSpend,
      explanation,
    };
  }

  private async assertCanSpend(): Promise<void> {
    const status = await this.status();
    if (!status.canSpend) {
      const reason = status.capMicros === 0 || status.remainingMicros <= 0 ? "budget" : "rate_limit";
      throw new AiUnavailableError(status.explanation, reason);
    }
  }

  private async record(entry: {
    purpose: string;
    provider: string;
    model: string;
    inputTokens?: number;
    outputTokens?: number;
    units?: number;
    costMicros: number;
    ok: boolean;
    error?: string | null;
    refId?: string | null;
  }): Promise<void> {
    await this.deps.usage.record({
      id: randomUUID(),
      purpose: entry.purpose,
      provider: entry.provider,
      model: entry.model,
      inputTokens: entry.inputTokens ?? 0,
      outputTokens: entry.outputTokens ?? 0,
      units: entry.units ?? 0,
      costMicros: entry.costMicros,
      ok: entry.ok,
      error: entry.error ?? null,
      refId: entry.refId ?? null,
      createdAt: this.now().toISOString(),
    });
  }

  async generateJson<T>(request: LlmJsonRequest, refId?: string): Promise<LlmJsonResult<T>> {
    const llm = this.deps.llm;
    if (!llm) throw new AiUnavailableError(this.deps.llmExplanation ?? "No AI model is connected. Set ANTHROPIC_API_KEY (or SALES_AI_PROVIDER=openai with OPENAI_API_KEY).", "not_configured");
    await this.assertCanSpend();
    try {
      const result = await llm.generateJson<T>(request);
      await this.record({
        purpose: request.purpose,
        provider: llm.provider,
        model: result.model,
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        costMicros: estimateTokenCostMicros(result.model, result.usage.inputTokens, result.usage.outputTokens),
        ok: true,
        refId,
      });
      return result;
    } catch (error) {
      // A failed call still counts toward the hourly limit, so a provider
      // outage cannot turn into a tight retry loop.
      await this.record({
        purpose: request.purpose,
        provider: llm.provider,
        model: llm.model,
        costMicros: 0,
        ok: false,
        error: error instanceof Error ? error.message.slice(0, 500) : String(error),
        refId,
      });
      throw error;
    }
  }

  /** Returns null when no embedder is configured — callers fall back to lexical search. */
  async embed(texts: string[], purpose: string, refId?: string): Promise<number[][] | null> {
    const embedder = this.deps.embedder;
    if (!embedder || texts.length === 0) return null;
    await this.assertCanSpend();
    const result = await embedder.embed(texts);
    await this.record({
      purpose,
      provider: "openai",
      model: embedder.model,
      inputTokens: result.tokens,
      costMicros: estimateTokenCostMicros(embedder.model, result.tokens, 0),
      ok: true,
      refId,
    });
    return result.vectors;
  }

  async transcribe(
    file: { data: Uint8Array; filename: string; mimeType: string },
    refId?: string
  ): Promise<TranscriptionResult> {
    const transcriber = this.deps.transcriber;
    if (!transcriber) {
      throw new AiUnavailableError("Transcription needs OPENAI_API_KEY. Paste a transcript instead, or add the key.", "not_configured");
    }
    await this.assertCanSpend();
    const result = await transcriber.transcribe(file);
    // Without a reported duration, assume roughly a minute per megabyte of
    // compressed video — conservative for short social clips.
    const seconds = result.durationSeconds ?? Math.max(60, (file.data.byteLength / (1024 * 1024)) * 60);
    await this.record({
      purpose: "transcription",
      provider: "openai",
      model: transcriber.model,
      units: Math.round(seconds),
      costMicros: estimateTranscriptionCostMicros(transcriber.model, seconds),
      ok: true,
      refId,
    });
    return result;
  }
}
