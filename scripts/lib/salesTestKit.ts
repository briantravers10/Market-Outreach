/**
 * Shared harness for the Sales AI test suites.
 *
 * Runs against a real SQLite file of its own (data/test-sales.db), never the
 * development database and never a remote one. Model, embedding and
 * transcription providers are deterministic fakes, so the suites exercise the
 * real queue, repositories and services without a key or a network call.
 */
import fs from "node:fs";
import path from "node:path";
import {
  AiGateway,
  AI_MONTHLY_CAP_KEY,
  type Embedder,
  type LlmClient,
  type LlmJsonRequest,
  type LlmJsonResult,
  type Repositories,
  type Transcriber,
} from "@market-outreach/core";
import { closeDb, createRepositories, defaultDbPath } from "@market-outreach/db";

let passed = 0;
let failed = 0;
const failures: string[] = [];

export function check(name: string, condition: boolean, detail = ""): void {
  if (condition) {
    passed += 1;
    console.log(`  PASS  ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

export function section(title: string): void {
  console.log(`\n${title}`);
  console.log("-".repeat(title.length));
}

export function finish(): void {
  console.log(`\n${"=".repeat(40)}\n${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.log(`\nFailures:\n${failures.map((f) => `  - ${f}`).join("\n")}`);
    process.exit(1);
  }
}

/** A fresh, isolated SQLite database for this run. */
export function freshRepositories(): Repositories {
  const url = process.env.DATABASE_URL?.trim();
  if (url && !/localhost|127\.0\.0\.1/.test(url)) {
    console.error("Refusing to run: DATABASE_URL points at a remote database.");
    process.exit(1);
  }
  delete process.env.DATABASE_URL;
  process.env.SEED_DB_PATH = "data/test-sales.db";
  closeDb();
  for (const suffix of ["", "-wal", "-shm"]) {
    const file = `${defaultDbPath()}${suffix}`;
    if (fs.existsSync(file)) fs.unlinkSync(file);
  }
  const uploads = path.join(path.dirname(defaultDbPath()), "test-uploads");
  fs.rmSync(uploads, { recursive: true, force: true });
  return createRepositories();
}

export function testUploadDir(): string {
  return path.join(path.dirname(defaultDbPath()), "test-uploads");
}

export type Responder = (request: LlmJsonRequest) => unknown;

/** A model that answers from a script and records what it was asked. */
export class FakeLlm implements LlmClient {
  readonly provider = "anthropic" as const;
  readonly model = "claude-opus-5-5";
  readonly calls: LlmJsonRequest[] = [];
  constructor(public responder: Responder) {}
  async generateJson<T>(request: LlmJsonRequest): Promise<LlmJsonResult<T>> {
    this.calls.push(request);
    const data = this.responder(request);
    if (data instanceof Error) throw data;
    return { data: data as T, usage: { inputTokens: 1000, outputTokens: 200 }, model: this.model };
  }
}

const VOCAB = [
  "price", "expens", "cost", "budget", "afford", "cheap", "money",
  "competitor", "already", "use", "platform", "switch", "current", "happy",
  "time", "busy", "later", "partner", "decide", "demo", "meeting", "call",
  "book", "follow", "interest", "different", "value", "result", "client",
];

/** Bag-of-concepts vectors: texts sharing ideas get a high cosine, unrelated ones a low one. */
export class FakeEmbedder implements Embedder {
  readonly model = "fake-embedding";
  calls = 0;
  async embed(texts: string[]): Promise<{ vectors: number[][]; tokens: number }> {
    this.calls += 1;
    const vectors = texts.map((text) => {
      const lower = text.toLowerCase();
      const v: number[] = VOCAB.map((stem) => (lower.includes(stem) ? 1 : 0));
      // Synonyms the vocabulary would otherwise miss.
      if (/too much|pricey|\$\d/.test(lower)) v[0] = 1;
      if (/square|vagaro|booksy|glossgenius|fresha/.test(lower)) v[7] = 1;
      v.push(0.01);
      return v;
    });
    return { vectors, tokens: texts.join(" ").length / 4 };
  }
}

export class FakeTranscriber implements Transcriber {
  readonly model = "whisper-1";
  readonly maxBytes = 25 * 1024 * 1024;
  calls = 0;
  constructor(private readonly text: string) {}
  async transcribe(): Promise<{ text: string; durationSeconds: number }> {
    this.calls += 1;
    return { text: this.text, durationSeconds: 90 };
  }
}

export async function gatewayWith(
  repos: Repositories,
  options: { llm?: LlmClient | null; embedder?: Embedder | null; transcriber?: Transcriber | null; capDollars?: number }
): Promise<AiGateway> {
  if (options.capDollars !== undefined) {
    await repos.settings.set(AI_MONTHLY_CAP_KEY, String(Math.round(options.capDollars * 100)));
  }
  return new AiGateway({
    usage: repos.sales.aiUsage,
    settings: repos.settings,
    llm: options.llm ?? null,
    embedder: options.embedder ?? null,
    transcriber: options.transcriber ?? null,
  });
}
