import type { Repositories } from "../types";
import { AiGateway, AiUnavailableError } from "./ai/gateway";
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
import { CommsService } from "../comms/commsService";
import { ResendEmailProvider, TwilioSmsProvider } from "../comms/providers";
import type { EmailProvider, SmsProvider } from "../comms/types";
import { ProductKnowledge } from "./product/productKnowledge";
import { ResponseAgent } from "./agent/responseAgent";
import { DraftService } from "./agent/drafts";
import { ApprovalService } from "./agent/approval";
import { pollMailbox } from "./integrations/mailboxSync";
import { LearningService } from "./learning/learning";
import { TeachService } from "./teach/teachService";
import { LessonReview } from "./teach/lessonReview";
import { EditLearning } from "./teach/editLearning";
import { classifyTeachLink, parseTeachInput } from "./teach/inputParser";
import { LinkUnavailableError, youtubeChannelUploads, type LinkFetchDeps } from "./teach/linkFetch";
import { errorMessage } from "./util";
import { CampaignService, type CampaignCrm } from "./outreach/campaigns";

/** Settings key for the name the agent signs replies with. Empty means no sign-off name. */
export const SENDER_NAME_KEY = "sales_sender_name";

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
  product: ProductKnowledge;
  comms: CommsService;
  /** Null when no AI model is connected: drafting then refuses with the reason. */
  agent: ResponseAgent | null;
  drafts: DraftService;
  approvals: ApprovalService;
  learning: LearningService;
  /** "Teach your AI": one box for links, files and notes. */
  teach: TeachService;
  /** Approve / reject / request changes on pending lessons. */
  review: LessonReview;
  /** Null when no AI model is connected. */
  editLearning: EditLearning | null;
  /** Email campaigns: first contact in versions, approval, paced sending, scoring. */
  campaigns: CampaignService;
  /** Environment, kept for the mailbox OAuth configuration. */
  env: Env;
  http?: SalesHttpTransport;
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
  /** Outbound providers; defaults read RESEND_* and TWILIO_* from the environment. */
  email?: EmailProvider;
  sms?: SmsProvider;
  extraHandlers?: (ctx: Omit<SalesContext, "handlers">) => JobHandlers;
  /** Link reading for tests (stubbed fetch / DNS). */
  links?: LinkFetchDeps;
  /** The CRM campaigns log to and read won deals from. Omitted: no CRM updates. */
  campaignCrm?: CampaignCrm | null;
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

  const product = new ProductKnowledge(repos.sales, gateway, now);
  const email = options.email ?? new ResendEmailProvider(env);
  const sms = options.sms ?? new TwilioSmsProvider(env);
  const comms = new CommsService({
    repo: repos.communications,
    email,
    sms,
    now: () => now().toISOString(),
  });
  const senderName = ((await repos.settings.get(SENDER_NAME_KEY)) ?? "").trim() || null;
  const agent = gateway.llm ? new ResponseAgent({ gateway, kb, product, senderName }) : null;
  const drafts = new DraftService({ repos, agent, comms, now });
  const approvals = new ApprovalService({ repos, box, env, http: options.http, now, drafts, email, sms, queue });

  const learning = new LearningService({ repos: repos.sales, gateway, kb, now });

  const youtubeApiKey = env.YOUTUBE_API_KEY?.trim() || undefined;
  const links: LinkFetchDeps = { youtubeApiKey, ...(options.links ?? {}) };
  const teach = new TeachService({ repos: repos.sales, training, instagramConnected, youtubeApiAvailable: Boolean(links.youtubeApiKey), now });
  const review = new LessonReview({ repos: repos.sales, kb, gateway: gateway.llm ? gateway : null, queue });
  const editLearning = gateway.llm ? new EditLearning({ repos: repos.sales, gateway, kb, now }) : null;
  const campaigns = new CampaignService({ repos, drafts, approvals, comms, queue, agent, gateway, crm: options.campaignCrm ?? null, now });

  /** Account and channel listings: tell the submission they finished, so its progress stops waiting. */
  const discovery = (run: (sourceId: string) => Promise<string | { message: string; problem: string }>) => async (job: { payload: Record<string, unknown>; attempts: number; maxAttempts: number }) => {
    const sourceId = String(job.payload.sourceId ?? "");
    try {
      const result = await run(sourceId);
      await teach.discoveryFinished(sourceId, typeof result === "string" ? undefined : result.problem);
      return typeof result === "string" ? result : result.message;
    } catch (error) {
      if (!(error instanceof AiUnavailableError) && job.attempts >= job.maxAttempts) await teach.discoveryFinished(sourceId, errorMessage(error));
      throw error;
    }
  };

  const base = {
    repos, gateway, queue, fileStore, kb, training, instagramConnected, meta, metaMissing: metaConfig.missing, box, product, comms, agent, drafts, approvals, learning,
    teach, review, editLearning, campaigns, env, http: options.http,
  };
  const handlers: JobHandlers = {
    process_item: async (job) =>
      processTrainingItem({ repos: repos.sales, gateway: gateway!, kb, queue, fileStore, links, product, now }, String(job.payload.itemId ?? "")),
    discover_channel: discovery(async (sourceId) => {
      const source = await repos.sales.training.getSource(sourceId);
      if (!source || source.kind !== "youtube_channel") return "Not a YouTube channel source.";
      if (!source.enabled) return "Source disabled; not listed.";
      const link = source.url ? classifyTeachLink(source.url) : null;
      const channel = link?.kind === "youtube_channel" ? { handle: link.handle, channelId: link.channelId } : { handle: null, channelId: null };
      const submission = source.submissionId ? await repos.sales.submissions.get(source.submissionId) : null;
      const ownerNote = submission ? parseTeachInput(submission.message).text || null : null;
      try {
        const { channelTitle, videos } = await youtubeChannelUploads(channel, links, 25);
        let created = 0;
        for (const video of videos) if ((await training.ingestChannelVideo(source, video, ownerNote)).created) created += 1;
        await repos.sales.training.updateSource({
          ...source,
          label: channelTitle ? `${channelTitle} (YouTube)` : source.label,
          status: "active",
          lastError: null,
          lastCheckedAt: now().toISOString(),
          updatedAt: now().toISOString(),
        });
        await repos.sales.training.refreshSourceCounters(source.id);
        return `Listed ${videos.length} video(s); ${created} new.`;
      } catch (error) {
        if (!(error instanceof LinkUnavailableError)) throw error;
        await repos.sales.training.updateSource({ ...source, status: "error", lastError: error.message, updatedAt: now().toISOString() });
        return { message: error.message, problem: error.message };
      }
    }),
    learn_from_edit: async (job) => {
      if (!editLearning) throw new AiUnavailableError(gateway.llmExplanation, "not_configured");
      const result = await editLearning.learnFromEdit(String(job.payload.draftId ?? ""));
      return result.lessonId ? `Proposed a lesson (${result.classification}).` : `No lesson: ${result.classification}.`;
    },
    embed_technique: async (job) => {
      const done = await kb.embed(String(job.payload.techniqueId ?? ""));
      return done ? "Embedded." : "Nothing to embed (no embedding provider, or the technique is gone).";
    },
    embed_product_entry: async (job) => {
      const done = await product.embed(String(job.payload.entryId ?? ""));
      return done ? "Embedded." : "Nothing to embed.";
    },
    generate_draft: async (job) => {
      const outcome = await drafts.draftReplyToInbound(String(job.payload.communicationId ?? ""));
      // No model connected: wait in the queue like every other AI job.
      if (outcome.kind === "blocked" && !agent) throw new AiUnavailableError(gateway.llmExplanation, "not_configured");
      return outcome.kind === "draft" ? `Draft ${outcome.draft.id} created.` : outcome.message;
    },
    draft_campaign_email: async (job) => {
      if (!agent) throw new AiUnavailableError(gateway.llmExplanation, "not_configured");
      return campaigns.draftEmail({
        campaignId: String(job.payload.campaignId ?? ""),
        leadId: String(job.payload.leadId ?? ""),
        variantKey: String(job.payload.variantKey ?? ""),
        followUpOf: job.payload.followUpOf ? String(job.payload.followUpOf) : null,
      });
    },
    send_campaign_emails: async () => campaigns.sendDue(),
    campaign_follow_ups: async () => campaigns.queueFollowUps(),
    campaign_crm_sync: async () => campaigns.syncCrm(),
    poll_mailbox: async (job) => (await pollMailbox({ repos, box, env, http: options.http, now, queue, comms }, String(job.payload.accountId ?? ""))).message,
    propose_techniques: async () => {
      // Waits in the queue like every other AI job when no model is connected.
      if (!gateway.llm) throw new AiUnavailableError(gateway.llmExplanation, "not_configured");
      return (await learning.generateProposals()).message;
    },
    sync_instagram_source: discovery((sourceId) => syncInstagramSource({ repos: repos.sales, client: meta, box, training, now }, sourceId)),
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
