import type { Repositories } from "../types";
import { AiGateway } from "./ai/gateway";
import { selectLlm } from "./ai/llm";
import { selectEmbedder, selectTranscriber } from "./ai/providers";
import { KnowledgeBase } from "./knowledge/knowledgeBase";
import { SalesQueue, type JobHandlers, type RunSummary } from "./queue/salesQueue";
import { selectFileStore, type FileStore } from "./training/fileStore";
import { processTrainingItem } from "./training/pipeline";
import { TrainingService } from "./training/trainingService";
import { logSalesActivity } from "./util";
import { syncInstagramSource } from "./integrations/instagram";
import { MetaGraphClient, metaConfigFromEnv } from "./integrations/metaGraph";
import { SecretBox } from "./integrations/secretBox";
import type { SalesHttpTransport } from "./integrations/http";

/**
 * One place that wires the Sales AI services together from the environment.
 *
 * The dashboard, the cron worker and the test suites all build the same object,
 * so there is exactly one answer to "which model, which store, which queue".
 * Later phases extend the handler table through `extraHandlers`.
 */

export type Env = Record<string, string | undefined>;

export interface SalesContext {
  repos: Repositories;
  gateway: AiGateway;
  queue: SalesQueue;
  fileStore: FileStore | null;
  kb: KnowledgeBase;
  training: TrainingService;
  instagramConnected: boolean;
  /** Null when META_APP_ID / META_APP_SECRET are missing (listed in metaMissing). */
  meta: MetaGraphClient | null;
  metaMissing: string[];
  /** Null when SALES_TOKEN_ENCRYPTION_KEY is missing or malformed. */
  box: SecretBox | null;
  handlers: JobHandlers;
}

export interface SalesContextOptions {
  repos: Repositories;
  env?: Env;
  /** Local directory for uploads in development; ignored on Vercel. */
  localUploadRoot?: string | null;
  /** Overrides for tests. */
  gateway?: AiGateway;
  fileStore?: FileStore | null;
  now?: () => Date;
  /** Stubbed HTTP for the integrations in tests. */
  http?: SalesHttpTransport;
  extraHandlers?: (ctx: Omit<SalesContext, "handlers">) => JobHandlers;
}

export async function createSalesContext(options: SalesContextOptions): Promise<SalesContext> {
  const env = options.env ?? process.env;
  const { repos } = options;
  const now = options.now ?? (() => new Date());

  let gateway = options.gateway;
  if (!gateway) {
    const llm = selectLlm(env);
    gateway = new AiGateway({
      usage: repos.sales.aiUsage,
      settings: repos.settings,
      llm: llm.client,
      llmExplanation: llm.explanation,
      embedder: selectEmbedder(env),
      transcriber: selectTranscriber(env),
      now,
    });
  }

  const fileStore = options.fileStore !== undefined ? options.fileStore : selectFileStore(env, options.localUploadRoot ?? null);
  const queue = new SalesQueue(repos.sales.jobs, now);
  const kb = new KnowledgeBase(repos.sales, gateway, now);
  const instagramConnected = (await repos.sales.integrations.list("instagram")).some((a) => a.status === "connected");
  const training = new TrainingService({ repos: repos.sales, queue, fileStore, instagramConnected, now });

  const metaConfig = metaConfigFromEnv(env);
  const meta = metaConfig.config ? new MetaGraphClient(metaConfig.config, options.http) : null;
  const box = SecretBox.fromEnv(env);

  const base = { repos, gateway, queue, fileStore, kb, training, instagramConnected, meta, metaMissing: metaConfig.missing, box };
  const handlers: JobHandlers = {
    process_item: async (job) => processTrainingItem({ repos: repos.sales, gateway: gateway!, kb, queue, fileStore, now }, String(job.payload.itemId ?? "")),
    embed_technique: async (job) => {
      const done = await kb.embed(String(job.payload.techniqueId ?? ""));
      return done ? "Embedded." : "Nothing to embed (no embedding provider, or the technique is gone).";
    },
    sync_instagram_source: async (job) => syncInstagramSource({ repos: repos.sales, client: meta, box, training, now }, String(job.payload.sourceId ?? "")),
    ...(options.extraHandlers ? options.extraHandlers(base) : {}),
  };
  return { ...base, handlers };
}

/**
 * Runs due background work for at most `timeBudgetMs`.
 *
 * Vercel functions are cut off at their max duration; stopping early with work
 * left queued is fine, because the next tick picks it up.
 */
export async function runSalesWorker(ctx: SalesContext, options: { workerId: string; timeBudgetMs?: number; limit?: number }): Promise<RunSummary> {
  const summary = await ctx.queue.runDue({
    workerId: options.workerId,
    handlers: ctx.handlers,
    limit: options.limit ?? 25,
    timeBudgetMs: options.timeBudgetMs ?? 45_000,
  });
  if (summary.claimed > 0) {
    await logSalesActivity(
      ctx.repos.sales.activity,
      "system",
      "worker_run",
      `Background worker ran ${summary.claimed} job(s): ${summary.succeeded} done, ${summary.retried} to retry, ${summary.deferred} deferred, ${summary.dead} gave up.`,
      { level: summary.dead > 0 ? "warn" : "info" }
    );
  }
  return summary;
}
