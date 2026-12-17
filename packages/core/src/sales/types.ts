/**
 * Trellis Sales AI — domain types and storage ports.
 *
 * Two agents share this model:
 *
 *   Sales Training Agent  — turns training sources (Instagram accounts, posts,
 *                           uploads, notes) into techniques in the knowledge base.
 *   Sales Response Agent  — reads approved techniques plus Trellis product facts
 *                           and drafts replies to customers for approval.
 *
 * The storage ports are implemented once in packages/db against the shared
 * SqlClient, so SQLite (dev/tests) and Postgres (Supabase) run the same SQL.
 */

// ---------------------------------------------------------------------------
// Training sources and items
// ---------------------------------------------------------------------------

export type TrainingSourceKind =
  | "instagram_account"
  | "instagram_post"
  | "video_upload"
  | "document_upload"
  | "image_upload"
  | "transcript"
  | "manual_note"
  // Added by "Teach your AI": anything pasted or attached in one box.
  | "web_page"
  | "video_link"
  | "youtube_channel"
  | "teach_message";

export type TrainingSourceStatus = "pending" | "active" | "error" | "needs_connection" | "manual_only";

export interface TrainingSource {
  id: string;
  kind: TrainingSourceKind;
  label: string;
  url: string | null;
  instagramUsername: string | null;
  enabled: boolean;
  /** The owner confirmed they may download this account's media for transcription. */
  allowMediaDownload: boolean;
  status: TrainingSourceStatus;
  lastCheckedAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  itemsFound: number;
  itemsProcessed: number;
  itemsFailed: number;
  notes: string | null;
  /** The "Teach your AI" submission this source came from, if any. */
  submissionId: string | null;
  createdAt: string;
  updatedAt: string;
}

export type TrainingItemKind = "post" | "reel" | "video" | "image" | "document" | "transcript" | "note" | "article" | "video_link";

export type TrainingItemStatus =
  | "pending"
  | "queued"
  | "transcribing"
  | "extracting"
  | "processed"
  | "skipped"
  | "failed"
  | "needs_input";

/**
 * How much of the original the system actually read.
 *
 * Shown beside every item because "processed" on a Reel whose audio we never
 * heard means something very different from "processed" on a full transcript.
 */
export type TrainingCoverage =
  | "unknown"
  | "caption_only"
  | "caption_and_transcript"
  | "transcript"
  | "document_text"
  | "image_text"
  | "manual_text"
  /** Readable text of a web page or article. */
  | "page_text"
  /** A video's public title/description only — what is said in it was not available. */
  | "description_only";

export interface TrainingItem {
  id: string;
  sourceId: string;
  dedupeKey: string;
  kind: TrainingItemKind;
  title: string | null;
  externalId: string | null;
  permalink: string | null;
  caption: string | null;
  mediaType: string | null;
  mediaUrl: string | null;
  storagePath: string | null;
  mimeType: string | null;
  sizeBytes: number | null;
  publishedAt: string | null;
  transcript: string | null;
  visualNotes: string | null;
  extractedText: string | null;
  contentHash: string | null;
  status: TrainingItemStatus;
  coverage: TrainingCoverage;
  error: string | null;
  attempts: number;
  techniquesCreated: number;
  metadata: Record<string, unknown>;
  submissionId: string | null;
  createdAt: string;
  updatedAt: string;
  processedAt: string | null;
}

// ---------------------------------------------------------------------------
// Knowledge base
// ---------------------------------------------------------------------------

export const TECHNIQUE_CATEGORIES = [
  "cold_outreach",
  "objection_handling",
  "pricing_objections",
  "competitor_objections",
  "customer_psychology",
  "negotiation",
  "follow_ups",
  "closing",
  "lead_qualification",
  "booking_demos",
  "email_communication",
  "text_communication",
  "communication_style",
] as const;

export type TechniqueCategory = (typeof TECHNIQUE_CATEGORIES)[number];

export const CATEGORY_LABELS: Record<TechniqueCategory, string> = {
  cold_outreach: "Cold outreach",
  objection_handling: "Objection handling",
  pricing_objections: "Pricing objections",
  competitor_objections: "Competitor objections",
  customer_psychology: "Customer psychology",
  negotiation: "Negotiation",
  follow_ups: "Follow-ups",
  closing: "Closing techniques",
  lead_qualification: "Lead qualification",
  booking_demos: "Booking demonstrations",
  email_communication: "Email communication",
  text_communication: "Text communication",
  communication_style: "Your communication style",
};

export type TechniqueStatus = "pending_review" | "approved" | "rejected" | "disabled";

export type TechniqueOrigin = "extracted" | "manual" | "proposed" | "learned_from_edit";

/**
 * How a newly learned lesson compares with what is already approved, as judged
 * when it was learned. Shown in Review so the owner is not asked to approve the
 * same advice twice, or advice that contradicts what they already chose.
 */
export type LessonRelation = "new" | "duplicate" | "refines" | "conflicts";

export interface TechniquePerformance {
  timesUsed: number;
  timesApproved: number;
  timesEdited: number;
  timesRejected: number;
  replies: number;
  positiveReplies: number;
  meetingsBooked: number;
  demosBooked: number;
  conversions: number;
}

export interface SalesTechnique extends TechniquePerformance {
  id: string;
  name: string;
  category: TechniqueCategory;
  explanation: string;
  whyItWorks: string;
  exampleObjection: string;
  recommendedResponse: string;
  alternativeResponses: string[];
  whenToUse: string;
  whenNotToUse: string;
  channels: Array<"email" | "sms">;
  tags: string[];
  status: TechniqueStatus;
  origin: TechniqueOrigin;
  sourceId: string | null;
  sourceItemId: string | null;
  sourceLabel: string | null;
  sourceUrl: string | null;
  sourceExcerpt: string | null;
  contentHash: string;
  embedding: number[] | null;
  embeddingModel: string | null;
  createdAt: string;
  updatedAt: string;
  reviewedAt: string | null;
  reviewedBy: string | null;
  relation: LessonRelation;
  relatedTechniqueId: string | null;
  relationNote: string | null;
  submissionId: string | null;
  /** 1 when learned; +1 for every change to its wording. */
  revision: number;
}

/** One earlier wording of a lesson, kept whenever it changes. */
export interface TechniqueRevision {
  id: string;
  techniqueId: string;
  revision: number;
  changeKind: "created" | "ai_revision" | "edited" | "status";
  /** The owner's words that caused it (feedback), or a short description. */
  note: string | null;
  snapshot: Record<string, unknown>;
  changedBy: string | null;
  createdAt: string;
}

export type TeachSubmissionStatus = "processing" | "needs_attention" | "done";

/** One message sent from the "Teach your AI" box, and how its processing is going. */
export interface TeachSubmission {
  id: string;
  message: string;
  attachments: Array<{ name: string; kind: string }>;
  /** What the system made of the input, one line per thing it recognised. */
  recognised: string[];
  /** Things it could not use, with what the owner can do instead. */
  problems: string[];
  status: TeachSubmissionStatus;
  itemsDiscovered: number;
  itemsProcessed: number;
  itemsSkipped: number;
  itemsFailed: number;
  itemsNeedInput: number;
  lessonsCreated: number;
  /** Account or channel listings still to run; their items are not counted yet. */
  discoveriesPending: number;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export interface TechniqueFilter {
  status?: TechniqueStatus | TechniqueStatus[];
  category?: TechniqueCategory;
  sourceId?: string;
  submissionId?: string;
  text?: string;
  limit?: number;
  offset?: number;
}

// ---------------------------------------------------------------------------
// Trellis product knowledge
// ---------------------------------------------------------------------------

export const PRODUCT_SECTIONS = [
  "features",
  "pricing",
  "target_industries",
  "integrations",
  "faq",
  "competitive_advantages",
  "limitations",
  "approved_offers",
  "approved_claims",
] as const;

export type ProductSection = (typeof PRODUCT_SECTIONS)[number];

export const PRODUCT_SECTION_LABELS: Record<ProductSection, string> = {
  features: "Product features",
  pricing: "Pricing",
  target_industries: "Target industries",
  integrations: "Integrations",
  faq: "Frequently asked questions",
  competitive_advantages: "Competitive advantages",
  limitations: "Product limitations",
  approved_offers: "Approved sales offers",
  approved_claims: "Approved product claims",
};

export type ProductEntryStatus = "active" | "draft" | "archived";

export interface ProductKnowledgeEntry {
  id: string;
  section: ProductSection;
  title: string;
  body: string;
  status: ProductEntryStatus;
  version: number;
  embedding: number[] | null;
  embeddingModel: string | null;
  updatedBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProductKnowledgeVersion {
  id: string;
  entryId: string;
  version: number;
  section: ProductSection;
  title: string;
  body: string;
  status: ProductEntryStatus;
  changedBy: string | null;
  changedAt: string;
}

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

export type SalesJobKind =
  | "process_item"
  | "sync_instagram_source"
  | "embed_technique"
  | "embed_product_entry"
  | "poll_mailbox"
  | "generate_draft"
  | "propose_techniques"
  | "learn_from_edit"
  | "discover_channel"
  | "draft_campaign_email"
  | "send_campaign_emails"
  | "campaign_follow_ups"
  | "campaign_crm_sync";

export type SalesJobStatus = "queued" | "running" | "succeeded" | "failed" | "dead" | "cancelled";

export interface SalesJob {
  id: string;
  kind: SalesJobKind;
  payload: Record<string, unknown>;
  status: SalesJobStatus;
  priority: number;
  attempts: number;
  maxAttempts: number;
  runAfter: string;
  lockedUntil: string | null;
  lockedBy: string | null;
  dedupeKey: string | null;
  lastError: string | null;
  result: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

// ---------------------------------------------------------------------------
// Drafts, outcomes, opt-outs, proposals
// ---------------------------------------------------------------------------

export type DraftStatus = "pending" | "saved" | "approved" | "sent" | "send_failed" | "rejected" | "superseded";

export type DraftGenerator = "ai" | "template";

export interface TechniqueReference {
  id: string;
  name: string;
  category: TechniqueCategory;
  sourceLabel: string | null;
  sourceUrl: string | null;
}

export interface ProductFactReference {
  id: string;
  section: ProductSection;
  title: string;
}

export interface SalesDraft {
  id: string;
  /** The outbound Communications Centre row this draft is stored as. */
  communicationId: string | null;
  inboundCommunicationId: string | null;
  threadKey: string | null;
  leadId: string | null;
  channel: "email" | "sms";
  recipient: string;
  recipientName: string | null;
  businessName: string | null;
  mailboxAccountId: string | null;
  subject: string | null;
  body: string;
  /** What the AI first wrote. Compared with `body` to learn from the owner's edits. */
  originalBody: string;
  intent: string | null;
  sentiment: string | null;
  objections: string[];
  buyingSignals: string[];
  optOut: boolean;
  nextAction: string | null;
  explanation: string | null;
  techniquesUsed: TechniqueReference[];
  productFactsUsed: ProductFactReference[];
  warnings: string[];
  generator: DraftGenerator;
  model: string | null;
  status: DraftStatus;
  feedback: "positive" | "negative" | null;
  feedbackNote: string | null;
  revisionOf: string | null;
  revisionInstruction: string | null;
  createdAt: string;
  updatedAt: string;
  decidedAt: string | null;
  /**
   * What the agent saw when it wrote this: the customer's message, the history
   * it was given, its analysis. Kept so a draft can be audited and revised, and
   * so practice drafts need no fake inbound message.
   */
  context: DraftContext;
}

export interface DraftContext {
  practice?: boolean;
  inboundSubject?: string | null;
  inboundBody?: string;
  inboundFrom?: string | null;
  historyCount?: number;
  interestLevel?: string;
  questions?: string[];
  searchQuery?: string;
  retrievalMode?: string;
  productKnowledgeEmpty?: boolean;
  /** Set on email-campaign drafts: these must go from a connected mailbox, never the fallback provider. */
  campaignId?: string;
  variantKey?: string;
  campaignStep?: "first" | "follow_up";
  /** A follow-up replies in the thread of this earlier outbound message. */
  replyToCommunicationId?: string | null;
  /** On a reply draft: the campaign email the person is answering. Display and reporting only. */
  answersCampaign?: { campaignId: string; campaignName: string; variantKey: string; variantName: string; step: "first" | "follow_up" } | null;
}

export type OutcomeKind =
  | "reply_received"
  | "positive_reply"
  | "negative_reply"
  | "meeting_booked"
  | "demo_booked"
  | "converted"
  | "not_interested"
  | "opted_out";

export interface SalesOutcome {
  id: string;
  kind: OutcomeKind;
  leadId: string | null;
  threadKey: string | null;
  draftId: string | null;
  communicationId: string | null;
  channel: "email" | "sms" | null;
  industry: string | null;
  techniqueIds: string[];
  recordedBy: "system" | "owner";
  notes: string | null;
  occurredAt: string;
  createdAt: string;
}

export interface OptOut {
  id: string;
  channel: "email" | "sms";
  address: string;
  leadId: string | null;
  reason: string;
  sourceCommunicationId: string | null;
  createdBy: string;
  createdAt: string;
}

export type ProposalKind = "new_technique" | "technique_update" | "product_update" | "campaign_round";

export interface SalesProposal {
  id: string;
  kind: ProposalKind;
  targetId: string | null;
  title: string;
  payload: Record<string, unknown>;
  rationale: string;
  evidence: string[];
  status: "open" | "accepted" | "dismissed";
  createdAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
}

export interface MessageMeta {
  communicationId: string;
  threadKey: string;
  mailboxAccountId: string | null;
  provider: string;
  externalId: string | null;
  externalThreadId: string | null;
  rfcMessageId: string | null;
  createdAt: string;
}

export type IntegrationProvider = "gmail" | "outlook" | "instagram";

export interface IntegrationAccount {
  id: string;
  provider: IntegrationProvider;
  accountEmail: string | null;
  displayName: string | null;
  externalUserId: string | null;
  encryptedRefreshToken: string | null;
  encryptedAccessToken: string | null;
  accessExpiresAt: string | null;
  scopes: string | null;
  status: "connected" | "error" | "disconnected";
  lastSyncAt: string | null;
  syncCursor: string | null;
  lastError: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface AiUsageRecord {
  id: string;
  purpose: string;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  /** Non-token units: audio seconds for transcription. */
  units: number;
  /** Millionths of a US dollar. */
  costMicros: number;
  ok: boolean;
  error: string | null;
  refId: string | null;
  createdAt: string;
}

export type SalesActor = "training_agent" | "response_agent" | "owner" | "system";

export interface SalesActivity {
  id: string;
  actor: SalesActor;
  action: string;
  level: "info" | "warn" | "error";
  subjectType: string | null;
  subjectId: string | null;
  detail: string;
  createdAt: string;
}

// ---------------------------------------------------------------------------
// Storage ports
// ---------------------------------------------------------------------------

export interface TrainingRepository {
  createSource(source: TrainingSource): Promise<TrainingSource>;
  updateSource(source: TrainingSource): Promise<TrainingSource>;
  getSource(id: string): Promise<TrainingSource | null>;
  findInstagramAccount(username: string): Promise<TrainingSource | null>;
  listSources(filter?: { enabled?: boolean; kind?: TrainingSourceKind }): Promise<TrainingSource[]>;
  deleteSource(id: string): Promise<void>;

  /** Inserts unless the dedupe key is already present. Returns null for a duplicate. */
  insertItemIfNew(item: TrainingItem): Promise<TrainingItem | null>;
  updateItem(item: TrainingItem): Promise<TrainingItem>;
  getItem(id: string): Promise<TrainingItem | null>;
  getItemByDedupeKey(key: string): Promise<TrainingItem | null>;
  findItemByContentHash(hash: string, excludeId?: string): Promise<TrainingItem | null>;
  listItems(filter?: { sourceId?: string; submissionId?: string; status?: TrainingItemStatus; limit?: number }): Promise<TrainingItem[]>;
  countItems(filter?: { sourceId?: string; status?: TrainingItemStatus }): Promise<number>;
  /** Recomputes found/processed/failed counters on the source from its items. */
  refreshSourceCounters(sourceId: string): Promise<void>;
}

export interface TechniqueRepository {
  /** Inserts unless the content hash already exists. Returns the existing row for a duplicate. */
  insertIfNew(technique: SalesTechnique): Promise<{ technique: SalesTechnique; created: boolean }>;
  update(technique: SalesTechnique): Promise<SalesTechnique>;
  get(id: string): Promise<SalesTechnique | null>;
  list(filter?: TechniqueFilter): Promise<SalesTechnique[]>;
  count(filter?: TechniqueFilter): Promise<number>;
  delete(id: string): Promise<void>;
  /** Atomic counter increments, so concurrent feedback cannot lose an update. */
  incrementPerformance(id: string, field: keyof TechniquePerformance, by?: number): Promise<void>;
  addRevision(revision: TechniqueRevision): Promise<void>;
  listRevisions(techniqueId: string): Promise<TechniqueRevision[]>;
}

export interface TeachSubmissionRepository {
  create(submission: TeachSubmission): Promise<TeachSubmission>;
  update(submission: TeachSubmission): Promise<TeachSubmission>;
  get(id: string): Promise<TeachSubmission | null>;
  list(limit?: number): Promise<TeachSubmission[]>;
  /** Recomputes the counters and status from the submission's items. */
  refresh(id: string, now: string): Promise<TeachSubmission | null>;
}

export interface ProductKnowledgeRepository {
  create(entry: ProductKnowledgeEntry): Promise<ProductKnowledgeEntry>;
  /** Writes the new version and archives the previous wording in history. */
  update(entry: ProductKnowledgeEntry, changedBy: string | null): Promise<ProductKnowledgeEntry>;
  get(id: string): Promise<ProductKnowledgeEntry | null>;
  list(filter?: { section?: ProductSection; status?: ProductEntryStatus | ProductEntryStatus[] }): Promise<ProductKnowledgeEntry[]>;
  history(entryId: string): Promise<ProductKnowledgeVersion[]>;
  delete(id: string): Promise<void>;
}

export interface SalesJobRepository {
  enqueue(job: SalesJob): Promise<{ job: SalesJob; created: boolean }>;
  /** Leases up to `limit` due jobs to `workerId`. Never returns a job another worker holds. */
  claimDue(workerId: string, now: string, leaseSeconds: number, limit: number, kinds?: SalesJobKind[]): Promise<SalesJob[]>;
  update(job: SalesJob): Promise<SalesJob>;
  get(id: string): Promise<SalesJob | null>;
  list(filter?: { status?: SalesJobStatus | SalesJobStatus[]; kind?: SalesJobKind; limit?: number }): Promise<SalesJob[]>;
  countByStatus(): Promise<Record<string, number>>;
}

export interface DraftRepository {
  create(draft: SalesDraft): Promise<SalesDraft>;
  update(draft: SalesDraft): Promise<SalesDraft>;
  get(id: string): Promise<SalesDraft | null>;
  /** `campaign`: "exclude" leaves out email-campaign drafts (they have their own page); "only" lists just those. */
  list(filter?: { status?: DraftStatus | DraftStatus[]; leadId?: string; inboundCommunicationId?: string; limit?: number; campaign?: "exclude" | "only" }): Promise<SalesDraft[]>;
  count(filter?: { status?: DraftStatus | DraftStatus[]; since?: string; campaign?: "exclude" | "only" }): Promise<number>;
}

export interface OutcomeRepository {
  record(outcome: SalesOutcome): Promise<SalesOutcome>;
  list(filter?: { kind?: OutcomeKind; leadId?: string; since?: string; limit?: number }): Promise<SalesOutcome[]>;
  countByKind(since?: string): Promise<Record<string, number>>;
}

export interface OptOutRepository {
  add(optOut: OptOut): Promise<OptOut>;
  find(channel: "email" | "sms", address: string): Promise<OptOut | null>;
  list(limit?: number): Promise<OptOut[]>;
  remove(id: string): Promise<void>;
}

export interface ProposalRepository {
  create(proposal: SalesProposal): Promise<SalesProposal>;
  update(proposal: SalesProposal): Promise<SalesProposal>;
  get(id: string): Promise<SalesProposal | null>;
  list(filter?: { status?: SalesProposal["status"]; limit?: number }): Promise<SalesProposal[]>;
}

export interface MessageMetaRepository {
  upsert(meta: MessageMeta): Promise<void>;
  get(communicationId: string): Promise<MessageMeta | null>;
  findByExternal(provider: string, externalId: string): Promise<MessageMeta | null>;
  listThread(threadKey: string): Promise<MessageMeta[]>;
  /** Most recent thread key used with this address, so a reply joins its conversation. */
  latestThreadForAddress(address: string): Promise<string | null>;
}

export interface IntegrationAccountRepository {
  upsert(account: IntegrationAccount): Promise<IntegrationAccount>;
  get(id: string): Promise<IntegrationAccount | null>;
  list(provider?: IntegrationProvider): Promise<IntegrationAccount[]>;
  delete(id: string): Promise<void>;
}

export interface AiUsageRepository {
  record(usage: AiUsageRecord): Promise<void>;
  /** Total estimated spend, in micro-dollars, since an instant. */
  spentSince(since: string): Promise<number>;
  callsSince(since: string): Promise<number>;
  summarize(since: string): Promise<Array<{ purpose: string; calls: number; costMicros: number }>>;
}

export interface SalesActivityRepository {
  log(entry: SalesActivity): Promise<void>;
  list(filter?: { actor?: SalesActor; level?: SalesActivity["level"]; limit?: number }): Promise<SalesActivity[]>;
}

/** Lead fields the response agent and inbound matching need, read straight from `leads`. */
export interface LeadSnapshot {
  id: string;
  businessName: string;
  industry: string;
  city: string;
  state: string;
  email: string | null;
  phone: string | null;
  website: string | null;
  bookingMethod: string | null;
  bookingProvider: string | null;
  prospectScore: number | null;
  notes: string | null;
}

export interface SalesLeadLookup {
  findByEmail(email: string): Promise<LeadSnapshot[]>;
  findByPhoneDigits(lastTen: string): Promise<LeadSnapshot[]>;
  get(id: string): Promise<LeadSnapshot | null>;
}

export interface SalesRepositories {
  training: TrainingRepository;
  techniques: TechniqueRepository;
  product: ProductKnowledgeRepository;
  jobs: SalesJobRepository;
  drafts: DraftRepository;
  outcomes: OutcomeRepository;
  optOuts: OptOutRepository;
  proposals: ProposalRepository;
  messageMeta: MessageMetaRepository;
  integrations: IntegrationAccountRepository;
  aiUsage: AiUsageRepository;
  activity: SalesActivityRepository;
  leads: SalesLeadLookup;
  submissions: TeachSubmissionRepository;
  campaigns: CampaignRepository;
}

// ---------------------------------------------------------------------------
// Email campaigns: first contact to many leads, in versions that are compared
// ---------------------------------------------------------------------------

export type EmailCampaignStatus = "drafting" | "ready" | "sending" | "paused" | "finished" | "cancelled";

/** One way of writing the first email. Every lead in a campaign gets exactly one. */
export interface CampaignVariant {
  /** "A", "B", "C". Stable for the life of the campaign. */
  key: string;
  name: string;
  /** How the email should approach them, in the owner's words. Guides the writer; never pasted in. */
  approach: string;
}

export interface CampaignAudience {
  city: string | null;
  industry: string | null;
  minScore: number | null;
  /** How many leads to write to. */
  size: number;
}

export interface CampaignSettings {
  /** Most emails sent per day across every campaign that uses these settings. */
  dailyLimit: number;
  /** Sending hours in the recipients' time zone, start inclusive, end exclusive. */
  startHour: number;
  endHour: number;
  weekdaysOnly: boolean;
  timeZone: string;
  /** Days without a reply before a follow-up is drafted. Null: no follow-ups. */
  followUpDays: number | null;
}

export interface CampaignReport {
  writtenAt: string;
  summary: string;
  /** Plain-language verdict, e.g. "B is ahead but there is not enough data yet". */
  verdict: string;
  model: string | null;
}

export interface OutreachCampaign {
  id: string;
  name: string;
  status: EmailCampaignStatus;
  audience: CampaignAudience;
  variants: CampaignVariant[];
  settings: CampaignSettings;
  /** 1 for a fresh campaign; a next round built from a report is previous + 1. */
  round: number;
  previousCampaignId: string | null;
  createdBy: string;
  /** Why it stopped early, or what is blocking it (no leads with email, no mailbox). */
  note: string | null;
  report: CampaignReport | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export type CampaignStep = "first" | "follow_up";

/** Links a draft to its campaign, version and lead, and tracks it through approval and sending. */
export interface CampaignMessage {
  draftId: string;
  campaignId: string;
  variantKey: string;
  leadId: string;
  step: CampaignStep;
  /** For a follow-up: the draft it follows. */
  followUpOf: string | null;
  /** When the owner approved it for sending. Null: still waiting for them. */
  approvedAt: string | null;
  approvedBy: string | null;
  /** Fingerprint of the words the owner approved; the sender refuses if they changed. */
  approvedHash: string | null;
  sentAt: string | null;
  /** Why it could not be sent, if it could not. */
  error: string | null;
  createdAt: string;
}

export interface CampaignRepository {
  create(campaign: OutreachCampaign): Promise<OutreachCampaign>;
  update(campaign: OutreachCampaign): Promise<OutreachCampaign>;
  get(id: string): Promise<OutreachCampaign | null>;
  list(filter?: { status?: EmailCampaignStatus | EmailCampaignStatus[]; limit?: number }): Promise<OutreachCampaign[]>;
  addMessage(message: CampaignMessage): Promise<CampaignMessage>;
  updateMessage(message: CampaignMessage): Promise<CampaignMessage>;
  getMessage(draftId: string): Promise<CampaignMessage | null>;
  listMessages(campaignId: string): Promise<CampaignMessage[]>;
  /** Every campaign message for a lead, newest first. */
  messagesForLead(leadId: string): Promise<CampaignMessage[]>;
  /** Approved and not yet sent, oldest approval first. */
  listQueued(limit: number): Promise<CampaignMessage[]>;
  /** Sent since an instant, across all campaigns: the daily limit. */
  countSentSince(since: string): Promise<number>;
  /** Sent first-contact messages older than `before` that have no follow-up yet. */
  listAwaitingFollowUp(before: string, limit: number): Promise<CampaignMessage[]>;
}
