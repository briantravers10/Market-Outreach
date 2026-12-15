import Anthropic from "@anthropic-ai/sdk";

/**
 * The language model behind both sales agents, behind one small interface.
 *
 * Every call asks for JSON matching a schema and gets parsed JSON back. That
 * is deliberate: neither agent ever acts on free text from a model. The model
 * proposes data (a technique, a draft, an analysis), code validates it, and a
 * human approves anything that leaves the building.
 *
 * Claude is the default and is called through the official SDK with
 * structured outputs. OpenAI is supported because the owner asked for the
 * choice; it is called over plain HTTP with `response_format: json_schema`,
 * the same way the rest of this codebase talks to third-party APIs.
 */

export type LlmContentPart =
  | { type: "text"; text: string }
  | { type: "image"; mediaType: "image/png" | "image/jpeg" | "image/gif" | "image/webp"; base64: string }
  | { type: "pdf"; base64: string };

export interface LlmJsonRequest {
  /** What the call is for — recorded against its cost. */
  purpose: string;
  system: string;
  content: LlmContentPart[];
  /** A JSON Schema the response must satisfy. */
  schema: Record<string, unknown>;
  maxTokens?: number;
  /** "low" for short classification, "medium" for drafting. */
  effort?: "low" | "medium" | "high";
}

export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface LlmJsonResult<T> {
  data: T;
  usage: LlmUsage;
  model: string;
}

export class LlmRefusalError extends Error {}
export class LlmOutputError extends Error {}

export interface LlmClient {
  readonly provider: "anthropic" | "openai";
  readonly model: string;
  generateJson<T>(request: LlmJsonRequest): Promise<LlmJsonResult<T>>;
}

export const DEFAULT_ANTHROPIC_MODEL = "claude-opus-5-5";
export const DEFAULT_OPENAI_MODEL = "gpt-5";

// ---------------------------------------------------------------------------
// Claude
// ---------------------------------------------------------------------------

export class ClaudeLlm implements LlmClient {
  readonly provider = "anthropic" as const;
  private readonly client: Anthropic;

  constructor(
    apiKey: string,
    readonly model: string = DEFAULT_ANTHROPIC_MODEL,
    client?: Anthropic
  ) {
    this.client = client ?? new Anthropic({ apiKey, maxRetries: 2 });
  }

  async generateJson<T>(request: LlmJsonRequest): Promise<LlmJsonResult<T>> {
    const content: Anthropic.Beta.BetaContentBlockParam[] = request.content.map((part) => {
      if (part.type === "image") {
        return { type: "image", source: { type: "base64", media_type: part.mediaType, data: part.base64 } };
      }
      if (part.type === "pdf") {
        return { type: "document", source: { type: "base64", media_type: "application/pdf", data: part.base64 } };
      }
      return { type: "text", text: part.text };
    });

    const response = await this.client.beta.messages.create({
      model: this.model,
      max_tokens: request.maxTokens ?? 16000,
      system: request.system,
      messages: [{ role: "user", content }],
      output_config: {
        effort: request.effort ?? "medium",
        format: { type: "json_schema", schema: request.schema },
      },
      // If a safety classifier declines (it can misfire on sales copy about
      // "objections" and "pressure"), the API retries on a fallback model in
      // the same call rather than failing the whole job.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    });

    if (response.stop_reason === "refusal") {
      throw new LlmRefusalError("The model declined this request.");
    }
    if (response.stop_reason === "max_tokens") {
      throw new LlmOutputError("The model's answer was cut off before it finished.");
    }
    const text = response.content
      .filter((block): block is Anthropic.Beta.BetaTextBlock => block.type === "text")
      .map((block) => block.text)
      .join("");
    let data: T;
    try {
      data = JSON.parse(text) as T;
    } catch {
      throw new LlmOutputError("The model returned something that was not valid JSON.");
    }
    return {
      data,
      model: response.model,
      usage: { inputTokens: response.usage.input_tokens ?? 0, outputTokens: response.usage.output_tokens ?? 0 },
    };
  }
}

// ---------------------------------------------------------------------------
// OpenAI
// ---------------------------------------------------------------------------

export type JsonTransport = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string }
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export const fetchJsonTransport: JsonTransport = async (url, init) => {
  const response = await fetch(url, init);
  return { ok: response.ok, status: response.status, text: () => response.text() };
};

export class OpenAiLlm implements LlmClient {
  readonly provider = "openai" as const;

  constructor(
    private readonly apiKey: string,
    readonly model: string = DEFAULT_OPENAI_MODEL,
    private readonly transport: JsonTransport = fetchJsonTransport
  ) {}

  async generateJson<T>(request: LlmJsonRequest): Promise<LlmJsonResult<T>> {
    const userContent = request.content.map((part) => {
      if (part.type === "image") {
        return { type: "image_url", image_url: { url: `data:${part.mediaType};base64,${part.base64}` } };
      }
      if (part.type === "pdf") {
        return { type: "file", file: { filename: "document.pdf", file_data: `data:application/pdf;base64,${part.base64}` } };
      }
      return { type: "text", text: part.text };
    });

    const response = await this.transport("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${this.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: this.model,
        max_completion_tokens: request.maxTokens ?? 16000,
        messages: [
          { role: "system", content: request.system },
          { role: "user", content: userContent },
        ],
        response_format: { type: "json_schema", json_schema: { name: "result", schema: request.schema, strict: false } },
      }),
    });
    const raw = await response.text();
    if (!response.ok) {
      throw new Error(`OpenAI refused the request (HTTP ${response.status}): ${raw.slice(0, 300)}`);
    }
    const parsed = JSON.parse(raw) as {
      model?: string;
      choices?: Array<{ message?: { content?: string; refusal?: string | null }; finish_reason?: string }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const choice = parsed.choices?.[0];
    if (choice?.message?.refusal) throw new LlmRefusalError(choice.message.refusal);
    if (choice?.finish_reason === "length") throw new LlmOutputError("The model's answer was cut off before it finished.");
    let data: T;
    try {
      data = JSON.parse(choice?.message?.content ?? "") as T;
    } catch {
      throw new LlmOutputError("The model returned something that was not valid JSON.");
    }
    return {
      data,
      model: parsed.model ?? this.model,
      usage: { inputTokens: parsed.usage?.prompt_tokens ?? 0, outputTokens: parsed.usage?.completion_tokens ?? 0 },
    };
  }
}

// ---------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------

export interface LlmSelection {
  client: LlmClient | null;
  /** Owner-facing: which model, or exactly what is missing. */
  explanation: string;
  missing: string[];
}

/**
 * Picks the model from the environment.
 *
 *   SALES_AI_PROVIDER  anthropic (default) | openai
 *   SALES_AI_MODEL     overrides the default model for that provider
 *   ANTHROPIC_API_KEY / OPENAI_API_KEY
 */
export function selectLlm(env: Record<string, string | undefined> = process.env): LlmSelection {
  const provider = (env.SALES_AI_PROVIDER ?? "anthropic").trim().toLowerCase();
  const model = env.SALES_AI_MODEL?.trim();
  if (provider === "openai") {
    const key = env.OPENAI_API_KEY?.trim();
    if (!key) {
      return {
        client: null,
        explanation: "SALES_AI_PROVIDER is openai but OPENAI_API_KEY is not set.",
        missing: ["OPENAI_API_KEY"],
      };
    }
    const client = new OpenAiLlm(key, model || DEFAULT_OPENAI_MODEL);
    return { client, explanation: `OpenAI ${client.model}`, missing: [] };
  }
  const key = env.ANTHROPIC_API_KEY?.trim();
  if (!key) {
    return {
      client: null,
      explanation: "No AI model is connected. Set ANTHROPIC_API_KEY (or SALES_AI_PROVIDER=openai with OPENAI_API_KEY).",
      missing: ["ANTHROPIC_API_KEY"],
    };
  }
  const client = new ClaudeLlm(key, model || DEFAULT_ANTHROPIC_MODEL);
  return { client, explanation: `Claude ${client.model}`, missing: [] };
}
