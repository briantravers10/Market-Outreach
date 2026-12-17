import { randomUUID } from "node:crypto";
import type {
  CampaignMessage,
  CampaignRepository,
  EmailCampaignStatus,
  OutreachCampaign,
  AiUsageRecord,
  AiUsageRepository,
  DraftRepository,
  DraftStatus,
  IntegrationAccount,
  IntegrationAccountRepository,
  IntegrationProvider,
  LeadSnapshot,
  MessageMeta,
  MessageMetaRepository,
  OptOut,
  OptOutRepository,
  OutcomeKind,
  OutcomeRepository,
  ProductEntryStatus,
  ProductKnowledgeEntry,
  ProductKnowledgeRepository,
  ProductKnowledgeVersion,
  ProductSection,
  ProposalRepository,
  SalesActivity,
  SalesActivityRepository,
  SalesActor,
  SalesDraft,
  SalesJob,
  SalesJobKind,
  SalesJobRepository,
  SalesJobStatus,
  SalesLeadLookup,
  SalesOutcome,
  SalesProposal,
  SalesRepositories,
  SalesTechnique,
  TechniqueFilter,
  TechniquePerformance,
  TechniqueRepository,
  TechniqueRevision,
  TeachSubmission,
  TeachSubmissionRepository,
  TrainingItem,
  TrainingItemStatus,
  TrainingRepository,
  TrainingSource,
  TrainingSourceKind,
} from "@market-outreach/core";
import type { SqlClient } from "../sqlClient";

/**
 * Storage for the Trellis Sales AI.
 *
 * Each table is described once as a list of (property, column, kind) and the
 * row mapping in both directions is derived from it. With thirteen tables that
 * is the difference between one place to get a column wrong and two.
 *
 * Everything here is plain SQL that SQLite and Postgres both accept, including
 * `ON CONFLICT ... DO NOTHING` and `RETURNING`, so the same statements serve
 * local development, the test suites and Supabase.
 */

type Kind = "text" | "int" | "bool" | "json" | "float";
type ColumnSpec = readonly [prop: string, column: string, kind: Kind];

function fromRow<T>(spec: readonly ColumnSpec[], row: Record<string, unknown>): T {
  const out: Record<string, unknown> = {};
  for (const [prop, column, kind] of spec) {
    const value = row[column];
    if (value === null || value === undefined) {
      out[prop] = kind === "bool" ? false : null;
      continue;
    }
    switch (kind) {
      case "int":
      case "float":
        // Postgres hands back BIGINT/aggregates as strings through node-pg.
        out[prop] = Number(value);
        break;
      case "bool":
        out[prop] = value === true || value === 1 || value === "1" || value === "true";
        break;
      case "json":
        try {
          out[prop] = typeof value === "string" ? JSON.parse(value) : value;
        } catch {
          out[prop] = null;
        }
        break;
      default:
        out[prop] = String(value);
    }
  }
  return out as T;
}

function toRow(spec: readonly ColumnSpec[], entity: object): Record<string, unknown> {
  const source = entity as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [prop, column, kind] of spec) {
    const value = source[prop];
    if (value === undefined || value === null) {
      out[column] = kind === "bool" ? 0 : null;
      continue;
    }
    if (kind === "bool") out[column] = value ? 1 : 0;
    else if (kind === "json") out[column] = JSON.stringify(value);
    else out[column] = value;
  }
  return out;
}

function insertSql(table: string, spec: readonly ColumnSpec[], suffix = ""): string {
  const columns = spec.map((s) => s[1]);
  return `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map((c) => `@${c}`).join(", ")}) ${suffix}`;
}

function updateSql(table: string, spec: readonly ColumnSpec[], key = "id", immutable: string[] = ["created_at"]): string {
  const sets = spec
    .map((s) => s[1])
    .filter((c) => c !== key && !immutable.includes(c))
    .map((c) => `${c} = @${c}`);
  return `UPDATE ${table} SET ${sets.join(", ")} WHERE ${key} = @${key}`;
}

function inList(values: string[], params: Record<string, unknown>, prefix: string): string {
  return values
    .map((value, i) => {
      params[`${prefix}${i}`] = value;
      return `@${prefix}${i}`;
    })
    .join(", ");
}

function clampLimit(limit: number | undefined, fallback: number, max = 1000): number {
  if (!Number.isFinite(limit)) return fallback;
  return Math.max(0, Math.min(max, Math.floor(limit as number)));
}

// ---------------------------------------------------------------------------
// Training sources and items
// ---------------------------------------------------------------------------

const SOURCE_SPEC: readonly ColumnSpec[] = [
  ["id", "id", "text"],
  ["kind", "kind", "text"],
  ["label", "label", "text"],
  ["url", "url", "text"],
  ["instagramUsername", "instagram_username", "text"],
  ["enabled", "enabled", "bool"],
  ["allowMediaDownload", "allow_media_download", "bool"],
  ["status", "status", "text"],
  ["lastCheckedAt", "last_checked_at", "text"],
  ["lastSuccessAt", "last_success_at", "text"],
  ["lastError", "last_error", "text"],
  ["itemsFound", "items_found", "int"],
  ["itemsProcessed", "items_processed", "int"],
  ["itemsFailed", "items_failed", "int"],
  ["notes", "notes", "text"],
  ["submissionId", "submission_id", "text"],
  ["createdAt", "created_at", "text"],
  ["updatedAt", "updated_at", "text"],
];

const ITEM_SPEC: readonly ColumnSpec[] = [
  ["id", "id", "text"],
  ["sourceId", "source_id", "text"],
  ["dedupeKey", "dedupe_key", "text"],
  ["kind", "kind", "text"],
  ["title", "title", "text"],
  ["externalId", "external_id", "text"],
  ["permalink", "permalink", "text"],
  ["caption", "caption", "text"],
  ["mediaType", "media_type", "text"],
  ["mediaUrl", "media_url", "text"],
  ["storagePath", "storage_path", "text"],
  ["mimeType", "mime_type", "text"],
  ["sizeBytes", "size_bytes", "int"],
  ["publishedAt", "published_at", "text"],
  ["transcript", "transcript", "text"],
  ["visualNotes", "visual_notes", "text"],
  ["extractedText", "extracted_text", "text"],
  ["contentHash", "content_hash", "text"],
  ["status", "status", "text"],
  ["coverage", "coverage", "text"],
  ["error", "error", "text"],
  ["attempts", "attempts", "int"],
  ["techniquesCreated", "techniques_created", "int"],
  ["metadata", "metadata", "json"],
  ["submissionId", "submission_id", "text"],
  ["createdAt", "created_at", "text"],
  ["updatedAt", "updated_at", "text"],
  ["processedAt", "processed_at", "text"],
];

class SqlTrainingRepository implements TrainingRepository {
  constructor(private readonly db: SqlClient) {}

  private source(row: unknown): TrainingSource {
    return fromRow<TrainingSource>(SOURCE_SPEC, row as Record<string, unknown>);
  }

  private item(row: unknown): TrainingItem {
    const item = fromRow<TrainingItem>(ITEM_SPEC, row as Record<string, unknown>);
    item.metadata = item.metadata ?? {};
    return item;
  }

  async createSource(source: TrainingSource): Promise<TrainingSource> {
    await this.db.prepare(insertSql("sales_training_sources", SOURCE_SPEC)).run(toRow(SOURCE_SPEC, source));
    return source;
  }

  async updateSource(source: TrainingSource): Promise<TrainingSource> {
    await this.db.prepare(updateSql("sales_training_sources", SOURCE_SPEC)).run(toRow(SOURCE_SPEC, source));
    return source;
  }

  async getSource(id: string): Promise<TrainingSource | null> {
    const row = await this.db.prepare("SELECT * FROM sales_training_sources WHERE id = ?").get(id);
    return row ? this.source(row) : null;
  }

  async findInstagramAccount(username: string): Promise<TrainingSource | null> {
    const row = await this.db
      .prepare("SELECT * FROM sales_training_sources WHERE kind = 'instagram_account' AND instagram_username = ?")
      .get(username.toLowerCase());
    return row ? this.source(row) : null;
  }

  async listSources(filter: { enabled?: boolean; kind?: TrainingSourceKind } = {}): Promise<TrainingSource[]> {
    const clauses: string[] = [];
    const params: Record<string, unknown> = {};
    if (filter.enabled !== undefined) {
      clauses.push("enabled = @enabled");
      params.enabled = filter.enabled ? 1 : 0;
    }
    if (filter.kind) {
      clauses.push("kind = @kind");
      params.kind = filter.kind;
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = await this.db.prepare(`SELECT * FROM sales_training_sources ${where} ORDER BY created_at DESC`).all(params);
    return rows.map((r) => this.source(r));
  }

  async deleteSource(id: string): Promise<void> {
    // Items go with their source; techniques already learned stay, keeping
    // their own copy of the source label and URL, because deleting a source is
    // "stop learning from this", not "forget what it taught".
    await this.db.prepare("DELETE FROM sales_training_items WHERE source_id = ?").run(id);
    await this.db.prepare("DELETE FROM sales_training_sources WHERE id = ?").run(id);
  }

  async insertItemIfNew(item: TrainingItem): Promise<TrainingItem | null> {
    const inserted = await this.db
      .prepare(insertSql("sales_training_items", ITEM_SPEC, "ON CONFLICT (dedupe_key) DO NOTHING RETURNING id"))
      .all(toRow(ITEM_SPEC, item));
    return inserted.length > 0 ? item : null;
  }

  async updateItem(item: TrainingItem): Promise<TrainingItem> {
    await this.db.prepare(updateSql("sales_training_items", ITEM_SPEC)).run(toRow(ITEM_SPEC, item));
    return item;
  }

  async getItem(id: string): Promise<TrainingItem | null> {
    const row = await this.db.prepare("SELECT * FROM sales_training_items WHERE id = ?").get(id);
    return row ? this.item(row) : null;
  }

  async getItemByDedupeKey(key: string): Promise<TrainingItem | null> {
    const row = await this.db.prepare("SELECT * FROM sales_training_items WHERE dedupe_key = ?").get(key);
    return row ? this.item(row) : null;
  }

  async findItemByContentHash(hash: string, excludeId?: string): Promise<TrainingItem | null> {
    const row = await this.db
      .prepare(
        `SELECT * FROM sales_training_items WHERE content_hash = @hash AND id <> @exclude
         AND status = 'processed' ORDER BY created_at LIMIT 1`
      )
      .get({ hash, exclude: excludeId ?? "" });
    return row ? this.item(row) : null;
  }

  async listItems(filter: { sourceId?: string; submissionId?: string; status?: TrainingItemStatus; limit?: number } = {}): Promise<TrainingItem[]> {
    const clauses: string[] = [];
    const params: Record<string, unknown> = {};
    if (filter.sourceId) {
      clauses.push("source_id = @sourceId");
      params.sourceId = filter.sourceId;
    }
    if (filter.submissionId) {
      clauses.push("submission_id = @submissionId");
      params.submissionId = filter.submissionId;
    }
    if (filter.status) {
      clauses.push("status = @status");
      params.status = filter.status;
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = await this.db
      .prepare(`SELECT * FROM sales_training_items ${where} ORDER BY created_at DESC LIMIT ${clampLimit(filter.limit, 200)}`)
      .all(params);
    return rows.map((r) => this.item(r));
  }

  async countItems(filter: { sourceId?: string; status?: TrainingItemStatus } = {}): Promise<number> {
    const clauses: string[] = [];
    const params: Record<string, unknown> = {};
    if (filter.sourceId) {
      clauses.push("source_id = @sourceId");
      params.sourceId = filter.sourceId;
    }
    if (filter.status) {
      clauses.push("status = @status");
      params.status = filter.status;
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const row = (await this.db.prepare(`SELECT COUNT(*) AS n FROM sales_training_items ${where}`).get(params)) as
      | { n: number | string }
      | undefined;
    return Number(row?.n ?? 0);
  }

  async refreshSourceCounters(sourceId: string): Promise<void> {
    const row = (await this.db
      .prepare(
        `SELECT COUNT(*) AS found,
                SUM(CASE WHEN status = 'processed' THEN 1 ELSE 0 END) AS processed,
                SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
         FROM sales_training_items WHERE source_id = ?`
      )
      .get(sourceId)) as { found: number | string; processed: number | string | null; failed: number | string | null };
    await this.db
      .prepare(
        `UPDATE sales_training_sources SET items_found = @found, items_processed = @processed, items_failed = @failed
         WHERE id = @id`
      )
      .run({
        id: sourceId,
        found: Number(row?.found ?? 0),
        processed: Number(row?.processed ?? 0),
        failed: Number(row?.failed ?? 0),
      });
  }
}

// ---------------------------------------------------------------------------
// Techniques
// ---------------------------------------------------------------------------

const TECHNIQUE_SPEC: readonly ColumnSpec[] = [
  ["id", "id", "text"],
  ["name", "name", "text"],
  ["category", "category", "text"],
  ["explanation", "explanation", "text"],
  ["whyItWorks", "why_it_works", "text"],
  ["exampleObjection", "example_objection", "text"],
  ["recommendedResponse", "recommended_response", "text"],
  ["alternativeResponses", "alternative_responses", "json"],
  ["whenToUse", "when_to_use", "text"],
  ["whenNotToUse", "when_not_to_use", "text"],
  ["channels", "channels", "json"],
  ["tags", "tags", "json"],
  ["status", "status", "text"],
  ["origin", "origin", "text"],
  ["sourceId", "source_id", "text"],
  ["sourceItemId", "source_item_id", "text"],
  ["sourceLabel", "source_label", "text"],
  ["sourceUrl", "source_url", "text"],
  ["sourceExcerpt", "source_excerpt", "text"],
  ["contentHash", "content_hash", "text"],
  ["embedding", "embedding", "json"],
  ["embeddingModel", "embedding_model", "text"],
  ["timesUsed", "times_used", "int"],
  ["timesApproved", "times_approved", "int"],
  ["timesEdited", "times_edited", "int"],
  ["timesRejected", "times_rejected", "int"],
  ["replies", "replies", "int"],
  ["positiveReplies", "positive_replies", "int"],
  ["meetingsBooked", "meetings_booked", "int"],
  ["demosBooked", "demos_booked", "int"],
  ["conversions", "conversions", "int"],
  ["createdAt", "created_at", "text"],
  ["updatedAt", "updated_at", "text"],
  ["reviewedAt", "reviewed_at", "text"],
  ["reviewedBy", "reviewed_by", "text"],
  ["relation", "relation", "text"],
  ["relatedTechniqueId", "related_technique_id", "text"],
  ["relationNote", "relation_note", "text"],
  ["submissionId", "submission_id", "text"],
  ["revision", "revision", "int"],
];

const REVISION_SPEC: readonly ColumnSpec[] = [
  ["id", "id", "text"],
  ["techniqueId", "technique_id", "text"],
  ["revision", "revision", "int"],
  ["changeKind", "change_kind", "text"],
  ["note", "note", "text"],
  ["snapshot", "snapshot", "json"],
  ["changedBy", "changed_by", "text"],
  ["createdAt", "created_at", "text"],
];

/** Counter columns callers may bump. Anything else is refused rather than interpolated. */
const PERFORMANCE_COLUMNS: Record<keyof TechniquePerformance, string> = {
  timesUsed: "times_used",
  timesApproved: "times_approved",
  timesEdited: "times_edited",
  timesRejected: "times_rejected",
  replies: "replies",
  positiveReplies: "positive_replies",
  meetingsBooked: "meetings_booked",
  demosBooked: "demos_booked",
  conversions: "conversions",
};

function techniqueWhere(filter: TechniqueFilter): { where: string; params: Record<string, unknown> } {
  const clauses: string[] = [];
  const params: Record<string, unknown> = {};
  if (filter.status) {
    const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
    clauses.push(`status IN (${inList(statuses, params, "st")})`);
  }
  if (filter.category) {
    clauses.push("category = @category");
    params.category = filter.category;
  }
  if (filter.sourceId) {
    clauses.push("source_id = @sourceId");
    params.sourceId = filter.sourceId;
  }
  if (filter.submissionId) {
    clauses.push("submission_id = @submissionId");
    params.submissionId = filter.submissionId;
  }
  if (filter.text?.trim()) {
    clauses.push(
      `(LOWER(name) LIKE @text OR LOWER(explanation) LIKE @text OR LOWER(example_objection) LIKE @text
        OR LOWER(recommended_response) LIKE @text OR LOWER(tags) LIKE @text)`
    );
    params.text = `%${filter.text.trim().toLowerCase()}%`;
  }
  return { where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", params };
}

class SqlTechniqueRepository implements TechniqueRepository {
  constructor(private readonly db: SqlClient) {}

  private map(row: unknown): SalesTechnique {
    const t = fromRow<SalesTechnique>(TECHNIQUE_SPEC, row as Record<string, unknown>);
    t.alternativeResponses = Array.isArray(t.alternativeResponses) ? t.alternativeResponses : [];
    t.channels = Array.isArray(t.channels) ? t.channels : [];
    t.tags = Array.isArray(t.tags) ? t.tags : [];
    t.embedding = Array.isArray(t.embedding) ? t.embedding : null;
    // Rows written before the redesign have no comparison and count as revision 1.
    t.relation = t.relation ?? "new";
    t.revision = t.revision || 1;
    return t;
  }

  async insertIfNew(technique: SalesTechnique): Promise<{ technique: SalesTechnique; created: boolean }> {
    const inserted = await this.db
      .prepare(insertSql("sales_techniques", TECHNIQUE_SPEC, "ON CONFLICT (content_hash) DO NOTHING RETURNING id"))
      .all(toRow(TECHNIQUE_SPEC, technique));
    if (inserted.length > 0) return { technique, created: true };
    const existing = await this.db.prepare("SELECT * FROM sales_techniques WHERE content_hash = ?").get(technique.contentHash);
    return { technique: existing ? this.map(existing) : technique, created: false };
  }

  async update(technique: SalesTechnique): Promise<SalesTechnique> {
    await this.db.prepare(updateSql("sales_techniques", TECHNIQUE_SPEC)).run(toRow(TECHNIQUE_SPEC, technique));
    return technique;
  }

  async get(id: string): Promise<SalesTechnique | null> {
    const row = await this.db.prepare("SELECT * FROM sales_techniques WHERE id = ?").get(id);
    return row ? this.map(row) : null;
  }

  async list(filter: TechniqueFilter = {}): Promise<SalesTechnique[]> {
    const { where, params } = techniqueWhere(filter);
    const limit = clampLimit(filter.limit, 500, 5000);
    const offset = clampLimit(filter.offset, 0, 1_000_000);
    const rows = await this.db
      .prepare(`SELECT * FROM sales_techniques ${where} ORDER BY updated_at DESC LIMIT ${limit} OFFSET ${offset}`)
      .all(params);
    return rows.map((r) => this.map(r));
  }

  async count(filter: TechniqueFilter = {}): Promise<number> {
    const { where, params } = techniqueWhere(filter);
    const row = (await this.db.prepare(`SELECT COUNT(*) AS n FROM sales_techniques ${where}`).get(params)) as
      | { n: number | string }
      | undefined;
    return Number(row?.n ?? 0);
  }

  async delete(id: string): Promise<void> {
    await this.db.prepare("DELETE FROM sales_techniques WHERE id = ?").run(id);
  }

  async incrementPerformance(id: string, field: keyof TechniquePerformance, by = 1): Promise<void> {
    const column = PERFORMANCE_COLUMNS[field];
    if (!column) throw new Error(`Unknown performance field: ${String(field)}`);
    await this.db
      .prepare(`UPDATE sales_techniques SET ${column} = ${column} + @by WHERE id = @id`)
      .run({ id, by: Math.trunc(by) });
  }

  async addRevision(revision: TechniqueRevision): Promise<void> {
    await this.db.prepare(insertSql("sales_technique_revisions", REVISION_SPEC)).run(toRow(REVISION_SPEC, revision));
  }

  async listRevisions(techniqueId: string): Promise<TechniqueRevision[]> {
    const rows = await this.db
      .prepare("SELECT * FROM sales_technique_revisions WHERE technique_id = ? ORDER BY revision DESC, created_at DESC LIMIT 100")
      .all(techniqueId);
    return rows.map((r) => {
      const rev = fromRow<TechniqueRevision>(REVISION_SPEC, r as Record<string, unknown>);
      rev.snapshot = rev.snapshot ?? {};
      return rev;
    });
  }
}

// ---------------------------------------------------------------------------
// "Teach your AI" submissions
// ---------------------------------------------------------------------------

const SUBMISSION_SPEC: readonly ColumnSpec[] = [
  ["id", "id", "text"],
  ["message", "message", "text"],
  ["attachments", "attachments", "json"],
  ["recognised", "recognised", "json"],
  ["problems", "problems", "json"],
  ["status", "status", "text"],
  ["itemsDiscovered", "items_discovered", "int"],
  ["itemsProcessed", "items_processed", "int"],
  ["itemsSkipped", "items_skipped", "int"],
  ["itemsFailed", "items_failed", "int"],
  ["itemsNeedInput", "items_need_input", "int"],
  ["lessonsCreated", "lessons_created", "int"],
  ["discoveriesPending", "discoveries_pending", "int"],
  ["createdBy", "created_by", "text"],
  ["createdAt", "created_at", "text"],
  ["updatedAt", "updated_at", "text"],
  ["finishedAt", "finished_at", "text"],
];

class SqlTeachSubmissionRepository implements TeachSubmissionRepository {
  constructor(private readonly db: SqlClient) {}

  private map(row: unknown): TeachSubmission {
    const s = fromRow<TeachSubmission>(SUBMISSION_SPEC, row as Record<string, unknown>);
    s.attachments = Array.isArray(s.attachments) ? s.attachments : [];
    s.recognised = Array.isArray(s.recognised) ? s.recognised : [];
    s.problems = Array.isArray(s.problems) ? s.problems : [];
    s.message = s.message ?? "";
    return s;
  }

  async create(submission: TeachSubmission): Promise<TeachSubmission> {
    await this.db.prepare(insertSql("sales_teach_submissions", SUBMISSION_SPEC)).run(toRow(SUBMISSION_SPEC, submission));
    return submission;
  }

  async update(submission: TeachSubmission): Promise<TeachSubmission> {
    await this.db.prepare(updateSql("sales_teach_submissions", SUBMISSION_SPEC)).run(toRow(SUBMISSION_SPEC, submission));
    return submission;
  }

  async get(id: string): Promise<TeachSubmission | null> {
    const row = await this.db.prepare("SELECT * FROM sales_teach_submissions WHERE id = ?").get(id);
    return row ? this.map(row) : null;
  }

  async list(limit = 20): Promise<TeachSubmission[]> {
    const rows = await this.db
      .prepare(`SELECT * FROM sales_teach_submissions ORDER BY created_at DESC LIMIT ${clampLimit(limit, 20, 200)}`)
      .all();
    return rows.map((r) => this.map(r));
  }

  async refresh(id: string, now: string): Promise<TeachSubmission | null> {
    const current = await this.get(id);
    if (!current) return null;
    const row = (await this.db
      .prepare(
        `SELECT COUNT(*) AS found,
                COALESCE(SUM(CASE WHEN status = 'processed' THEN 1 ELSE 0 END), 0) AS processed,
                COALESCE(SUM(CASE WHEN status = 'skipped' THEN 1 ELSE 0 END), 0) AS skipped,
                COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed,
                COALESCE(SUM(CASE WHEN status = 'needs_input' THEN 1 ELSE 0 END), 0) AS need_input,
                COALESCE(SUM(CASE WHEN status IN ('pending', 'queued', 'transcribing', 'extracting') THEN 1 ELSE 0 END), 0) AS in_flight,
                COALESCE(SUM(techniques_created), 0) AS lessons
         FROM sales_training_items WHERE submission_id = ?`
      )
      .get(id)) as Record<string, unknown>;
    const n = (key: string) => Number(row?.[key] ?? 0);
    const inFlight = n("in_flight") > 0 || current.discoveriesPending > 0;
    const attention = n("failed") > 0 || n("need_input") > 0 || (n("found") === 0 && current.problems.length > 0);
    const status: TeachSubmission["status"] = inFlight ? "processing" : attention ? "needs_attention" : "done";
    const updated: TeachSubmission = {
      ...current,
      itemsDiscovered: n("found"),
      itemsProcessed: n("processed"),
      itemsSkipped: n("skipped"),
      itemsFailed: n("failed"),
      itemsNeedInput: n("need_input"),
      lessonsCreated: n("lessons"),
      status,
      updatedAt: now,
      finishedAt: inFlight ? null : current.finishedAt ?? now,
    };
    await this.update(updated);
    return updated;
  }
}

// ---------------------------------------------------------------------------
// Product knowledge
// ---------------------------------------------------------------------------

const PRODUCT_SPEC: readonly ColumnSpec[] = [
  ["id", "id", "text"],
  ["section", "section", "text"],
  ["title", "title", "text"],
  ["body", "body", "text"],
  ["status", "status", "text"],
  ["version", "version", "int"],
  ["embedding", "embedding", "json"],
  ["embeddingModel", "embedding_model", "text"],
  ["updatedBy", "updated_by", "text"],
  ["createdAt", "created_at", "text"],
  ["updatedAt", "updated_at", "text"],
];

const PRODUCT_HISTORY_SPEC: readonly ColumnSpec[] = [
  ["id", "id", "text"],
  ["entryId", "entry_id", "text"],
  ["version", "version", "int"],
  ["section", "section", "text"],
  ["title", "title", "text"],
  ["body", "body", "text"],
  ["status", "status", "text"],
  ["changedBy", "changed_by", "text"],
  ["changedAt", "changed_at", "text"],
];

class SqlProductKnowledgeRepository implements ProductKnowledgeRepository {
  constructor(private readonly db: SqlClient) {}

  private map(row: unknown): ProductKnowledgeEntry {
    const entry = fromRow<ProductKnowledgeEntry>(PRODUCT_SPEC, row as Record<string, unknown>);
    entry.embedding = Array.isArray(entry.embedding) ? entry.embedding : null;
    return entry;
  }

  async create(entry: ProductKnowledgeEntry): Promise<ProductKnowledgeEntry> {
    await this.db.prepare(insertSql("product_knowledge", PRODUCT_SPEC)).run(toRow(PRODUCT_SPEC, entry));
    return entry;
  }

  async update(entry: ProductKnowledgeEntry, changedBy: string | null): Promise<ProductKnowledgeEntry> {
    const previous = await this.get(entry.id);
    // History records wording that was replaced. Writes that keep the version
    // (an embedding being attached) are not a new version of anything.
    if (previous && previous.version !== entry.version) {
      const version: ProductKnowledgeVersion = {
        id: randomUUID(),
        entryId: previous.id,
        version: previous.version,
        section: previous.section,
        title: previous.title,
        body: previous.body,
        status: previous.status,
        changedBy,
        changedAt: entry.updatedAt,
      };
      await this.db
        .prepare(insertSql("product_knowledge_history", PRODUCT_HISTORY_SPEC))
        .run(toRow(PRODUCT_HISTORY_SPEC, version));
    }
    await this.db.prepare(updateSql("product_knowledge", PRODUCT_SPEC)).run(toRow(PRODUCT_SPEC, entry));
    return entry;
  }

  async get(id: string): Promise<ProductKnowledgeEntry | null> {
    const row = await this.db.prepare("SELECT * FROM product_knowledge WHERE id = ?").get(id);
    return row ? this.map(row) : null;
  }

  async list(
    filter: { section?: ProductSection; status?: ProductEntryStatus | ProductEntryStatus[] } = {}
  ): Promise<ProductKnowledgeEntry[]> {
    const clauses: string[] = [];
    const params: Record<string, unknown> = {};
    if (filter.section) {
      clauses.push("section = @section");
      params.section = filter.section;
    }
    if (filter.status) {
      const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
      clauses.push(`status IN (${inList(statuses, params, "st")})`);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = await this.db.prepare(`SELECT * FROM product_knowledge ${where} ORDER BY section, title`).all(params);
    return rows.map((r) => this.map(r));
  }

  async history(entryId: string): Promise<ProductKnowledgeVersion[]> {
    const rows = await this.db
      .prepare("SELECT * FROM product_knowledge_history WHERE entry_id = ? ORDER BY version DESC")
      .all(entryId);
    return rows.map((r) => fromRow<ProductKnowledgeVersion>(PRODUCT_HISTORY_SPEC, r as Record<string, unknown>));
  }

  async delete(id: string): Promise<void> {
    await this.db.prepare("DELETE FROM product_knowledge WHERE id = ?").run(id);
  }
}

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

const JOB_SPEC: readonly ColumnSpec[] = [
  ["id", "id", "text"],
  ["kind", "kind", "text"],
  ["payload", "payload", "json"],
  ["status", "status", "text"],
  ["priority", "priority", "int"],
  ["attempts", "attempts", "int"],
  ["maxAttempts", "max_attempts", "int"],
  ["runAfter", "run_after", "text"],
  ["lockedUntil", "locked_until", "text"],
  ["lockedBy", "locked_by", "text"],
  ["dedupeKey", "dedupe_key", "text"],
  ["lastError", "last_error", "text"],
  ["result", "result", "text"],
  ["createdAt", "created_at", "text"],
  ["updatedAt", "updated_at", "text"],
  ["finishedAt", "finished_at", "text"],
];

class SqlSalesJobRepository implements SalesJobRepository {
  constructor(private readonly db: SqlClient) {}

  private map(row: unknown): SalesJob {
    const job = fromRow<SalesJob>(JOB_SPEC, row as Record<string, unknown>);
    job.payload = job.payload ?? {};
    return job;
  }

  async enqueue(job: SalesJob): Promise<{ job: SalesJob; created: boolean }> {
    if (job.dedupeKey) {
      // One live job per key. A finished job with the same key does not block
      // a new one — re-processing on request is legitimate.
      const existing = await this.db
        .prepare("SELECT * FROM sales_jobs WHERE dedupe_key = ? AND status IN ('queued', 'running') LIMIT 1")
        .get(job.dedupeKey);
      if (existing) return { job: this.map(existing), created: false };
    }
    await this.db.prepare(insertSql("sales_jobs", JOB_SPEC)).run(toRow(JOB_SPEC, job));
    return { job, created: true };
  }

  async claimDue(
    workerId: string,
    now: string,
    leaseSeconds: number,
    limit: number,
    kinds?: SalesJobKind[]
  ): Promise<SalesJob[]> {
    const params: Record<string, unknown> = { now };
    const kindClause = kinds?.length ? `AND kind IN (${inList(kinds, params, "k")})` : "";
    // A running job whose lease has lapsed belongs to a worker that died
    // mid-job (a serverless function that hit its time limit). It is claimable
    // again; the attempt it used still counts.
    const candidates = (await this.db
      .prepare(
        `SELECT id FROM sales_jobs
         WHERE ((status = 'queued' AND run_after <= @now) OR (status = 'running' AND locked_until < @now))
         ${kindClause}
         ORDER BY priority DESC, run_after ASC LIMIT ${clampLimit(limit, 5, 100)}`
      )
      .all(params)) as Array<{ id: string }>;

    const lockedUntil = new Date(Date.parse(now) + leaseSeconds * 1000).toISOString();
    const claimed: SalesJob[] = [];
    for (const { id } of candidates) {
      // Compare-and-swap: the WHERE repeats the claimability test, so if two
      // workers race for the same row exactly one UPDATE matches it.
      const rows = await this.db
        .prepare(
          `UPDATE sales_jobs SET status = 'running', locked_by = @worker, locked_until = @lockedUntil,
             attempts = attempts + 1, updated_at = @now
           WHERE id = @id AND ((status = 'queued' AND run_after <= @now) OR (status = 'running' AND locked_until < @now))
           RETURNING *`
        )
        .all({ id, worker: workerId, lockedUntil, now });
      if (rows.length > 0) claimed.push(this.map(rows[0]));
    }
    return claimed;
  }

  async update(job: SalesJob): Promise<SalesJob> {
    await this.db.prepare(updateSql("sales_jobs", JOB_SPEC)).run(toRow(JOB_SPEC, job));
    return job;
  }

  async get(id: string): Promise<SalesJob | null> {
    const row = await this.db.prepare("SELECT * FROM sales_jobs WHERE id = ?").get(id);
    return row ? this.map(row) : null;
  }

  async list(
    filter: { status?: SalesJobStatus | SalesJobStatus[]; kind?: SalesJobKind; limit?: number } = {}
  ): Promise<SalesJob[]> {
    const clauses: string[] = [];
    const params: Record<string, unknown> = {};
    if (filter.status) {
      const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
      clauses.push(`status IN (${inList(statuses, params, "st")})`);
    }
    if (filter.kind) {
      clauses.push("kind = @kind");
      params.kind = filter.kind;
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = await this.db
      .prepare(`SELECT * FROM sales_jobs ${where} ORDER BY updated_at DESC LIMIT ${clampLimit(filter.limit, 100)}`)
      .all(params);
    return rows.map((r) => this.map(r));
  }

  async countByStatus(): Promise<Record<string, number>> {
    const rows = (await this.db.prepare("SELECT status, COUNT(*) AS n FROM sales_jobs GROUP BY status").all()) as Array<{
      status: string;
      n: number | string;
    }>;
    return Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
  }
}

// ---------------------------------------------------------------------------
// Drafts
// ---------------------------------------------------------------------------

const DRAFT_SPEC: readonly ColumnSpec[] = [
  ["id", "id", "text"],
  ["communicationId", "communication_id", "text"],
  ["inboundCommunicationId", "inbound_communication_id", "text"],
  ["threadKey", "thread_key", "text"],
  ["leadId", "lead_id", "text"],
  ["channel", "channel", "text"],
  ["recipient", "recipient", "text"],
  ["recipientName", "recipient_name", "text"],
  ["businessName", "business_name", "text"],
  ["mailboxAccountId", "mailbox_account_id", "text"],
  ["subject", "subject", "text"],
  ["body", "body", "text"],
  ["originalBody", "original_body", "text"],
  ["intent", "intent", "text"],
  ["sentiment", "sentiment", "text"],
  ["objections", "objections", "json"],
  ["buyingSignals", "buying_signals", "json"],
  ["optOut", "opt_out", "bool"],
  ["nextAction", "next_action", "text"],
  ["explanation", "explanation", "text"],
  ["techniquesUsed", "techniques_used", "json"],
  ["productFactsUsed", "product_facts_used", "json"],
  ["warnings", "warnings", "json"],
  ["generator", "generator", "text"],
  ["model", "model", "text"],
  ["status", "status", "text"],
  ["feedback", "feedback", "text"],
  ["feedbackNote", "feedback_note", "text"],
  ["revisionOf", "revision_of", "text"],
  ["revisionInstruction", "revision_instruction", "text"],
  ["createdAt", "created_at", "text"],
  ["updatedAt", "updated_at", "text"],
  ["decidedAt", "decided_at", "text"],
  ["context", "context", "json"],
];

class SqlDraftRepository implements DraftRepository {
  constructor(private readonly db: SqlClient) {}

  private map(row: unknown): SalesDraft {
    const d = fromRow<SalesDraft>(DRAFT_SPEC, row as Record<string, unknown>);
    for (const key of ["objections", "buyingSignals", "techniquesUsed", "productFactsUsed", "warnings"] as const) {
      if (!Array.isArray(d[key])) (d as unknown as Record<string, unknown>)[key] = [];
    }
    return d;
  }

  async create(draft: SalesDraft): Promise<SalesDraft> {
    await this.db.prepare(insertSql("sales_drafts", DRAFT_SPEC)).run(toRow(DRAFT_SPEC, draft));
    return draft;
  }

  async update(draft: SalesDraft): Promise<SalesDraft> {
    await this.db.prepare(updateSql("sales_drafts", DRAFT_SPEC)).run(toRow(DRAFT_SPEC, draft));
    return draft;
  }

  async get(id: string): Promise<SalesDraft | null> {
    const row = await this.db.prepare("SELECT * FROM sales_drafts WHERE id = ?").get(id);
    return row ? this.map(row) : null;
  }

  async list(
    filter: { status?: DraftStatus | DraftStatus[]; leadId?: string; inboundCommunicationId?: string; limit?: number; campaign?: "exclude" | "only" } = {}
  ): Promise<SalesDraft[]> {
    const clauses: string[] = [];
    const params: Record<string, unknown> = {};
    if (filter.campaign) clauses.push(`${filter.campaign === "exclude" ? "NOT " : ""}EXISTS (SELECT 1 FROM sales_campaign_messages m WHERE m.draft_id = sales_drafts.id)`);
    if (filter.status) {
      const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
      clauses.push(`status IN (${inList(statuses, params, "st")})`);
    }
    if (filter.leadId) {
      clauses.push("lead_id = @leadId");
      params.leadId = filter.leadId;
    }
    if (filter.inboundCommunicationId) {
      clauses.push("inbound_communication_id = @inbound");
      params.inbound = filter.inboundCommunicationId;
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = await this.db
      .prepare(`SELECT * FROM sales_drafts ${where} ORDER BY created_at DESC LIMIT ${clampLimit(filter.limit, 100)}`)
      .all(params);
    return rows.map((r) => this.map(r));
  }

  async count(filter: { status?: DraftStatus | DraftStatus[]; since?: string; campaign?: "exclude" | "only" } = {}): Promise<number> {
    const clauses: string[] = [];
    const params: Record<string, unknown> = {};
    if (filter.campaign) clauses.push(`${filter.campaign === "exclude" ? "NOT " : ""}EXISTS (SELECT 1 FROM sales_campaign_messages m WHERE m.draft_id = sales_drafts.id)`);
    if (filter.status) {
      const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
      clauses.push(`status IN (${inList(statuses, params, "st")})`);
    }
    if (filter.since) {
      clauses.push("created_at >= @since");
      params.since = filter.since;
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const row = (await this.db.prepare(`SELECT COUNT(*) AS n FROM sales_drafts ${where}`).get(params)) as
      | { n: number | string }
      | undefined;
    return Number(row?.n ?? 0);
  }
}

// ---------------------------------------------------------------------------
// Outcomes, opt-outs, proposals
// ---------------------------------------------------------------------------

const OUTCOME_SPEC: readonly ColumnSpec[] = [
  ["id", "id", "text"],
  ["kind", "kind", "text"],
  ["leadId", "lead_id", "text"],
  ["threadKey", "thread_key", "text"],
  ["draftId", "draft_id", "text"],
  ["communicationId", "communication_id", "text"],
  ["channel", "channel", "text"],
  ["industry", "industry", "text"],
  ["techniqueIds", "technique_ids", "json"],
  ["recordedBy", "recorded_by", "text"],
  ["notes", "notes", "text"],
  ["occurredAt", "occurred_at", "text"],
  ["createdAt", "created_at", "text"],
];

class SqlOutcomeRepository implements OutcomeRepository {
  constructor(private readonly db: SqlClient) {}

  async record(outcome: SalesOutcome): Promise<SalesOutcome> {
    await this.db.prepare(insertSql("sales_outcomes", OUTCOME_SPEC)).run(toRow(OUTCOME_SPEC, outcome));
    return outcome;
  }

  async list(filter: { kind?: OutcomeKind; leadId?: string; since?: string; limit?: number } = {}): Promise<SalesOutcome[]> {
    const clauses: string[] = [];
    const params: Record<string, unknown> = {};
    if (filter.kind) {
      clauses.push("kind = @kind");
      params.kind = filter.kind;
    }
    if (filter.leadId) {
      clauses.push("lead_id = @leadId");
      params.leadId = filter.leadId;
    }
    if (filter.since) {
      clauses.push("occurred_at >= @since");
      params.since = filter.since;
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = await this.db
      .prepare(`SELECT * FROM sales_outcomes ${where} ORDER BY occurred_at DESC LIMIT ${clampLimit(filter.limit, 500, 10000)}`)
      .all(params);
    return rows.map((r) => {
      const o = fromRow<SalesOutcome>(OUTCOME_SPEC, r as Record<string, unknown>);
      o.techniqueIds = Array.isArray(o.techniqueIds) ? o.techniqueIds : [];
      return o;
    });
  }

  async countByKind(since?: string): Promise<Record<string, number>> {
    const rows = (await this.db
      .prepare(`SELECT kind, COUNT(*) AS n FROM sales_outcomes ${since ? "WHERE occurred_at >= @since" : ""} GROUP BY kind`)
      .all(since ? { since } : {})) as Array<{ kind: string; n: number | string }>;
    return Object.fromEntries(rows.map((r) => [r.kind, Number(r.n)]));
  }
}

const OPT_OUT_SPEC: readonly ColumnSpec[] = [
  ["id", "id", "text"],
  ["channel", "channel", "text"],
  ["address", "address", "text"],
  ["leadId", "lead_id", "text"],
  ["reason", "reason", "text"],
  ["sourceCommunicationId", "source_communication_id", "text"],
  ["createdBy", "created_by", "text"],
  ["createdAt", "created_at", "text"],
];

class SqlOptOutRepository implements OptOutRepository {
  constructor(private readonly db: SqlClient) {}

  async add(optOut: OptOut): Promise<OptOut> {
    await this.db
      .prepare(insertSql("contact_opt_outs", OPT_OUT_SPEC, "ON CONFLICT (channel, address) DO NOTHING"))
      .run(toRow(OPT_OUT_SPEC, optOut));
    return (await this.find(optOut.channel, optOut.address)) ?? optOut;
  }

  async find(channel: "email" | "sms", address: string): Promise<OptOut | null> {
    const row = await this.db
      .prepare("SELECT * FROM contact_opt_outs WHERE channel = ? AND address = ?")
      .get(channel, address);
    return row ? fromRow<OptOut>(OPT_OUT_SPEC, row as Record<string, unknown>) : null;
  }

  async list(limit = 500): Promise<OptOut[]> {
    const rows = await this.db
      .prepare(`SELECT * FROM contact_opt_outs ORDER BY created_at DESC LIMIT ${clampLimit(limit, 500, 10000)}`)
      .all();
    return rows.map((r) => fromRow<OptOut>(OPT_OUT_SPEC, r as Record<string, unknown>));
  }

  async remove(id: string): Promise<void> {
    await this.db.prepare("DELETE FROM contact_opt_outs WHERE id = ?").run(id);
  }
}

const PROPOSAL_SPEC: readonly ColumnSpec[] = [
  ["id", "id", "text"],
  ["kind", "kind", "text"],
  ["targetId", "target_id", "text"],
  ["title", "title", "text"],
  ["payload", "payload", "json"],
  ["rationale", "rationale", "text"],
  ["evidence", "evidence", "json"],
  ["status", "status", "text"],
  ["createdAt", "created_at", "text"],
  ["decidedAt", "decided_at", "text"],
  ["decidedBy", "decided_by", "text"],
];

class SqlProposalRepository implements ProposalRepository {
  constructor(private readonly db: SqlClient) {}

  private map(row: unknown): SalesProposal {
    const p = fromRow<SalesProposal>(PROPOSAL_SPEC, row as Record<string, unknown>);
    p.payload = p.payload ?? {};
    p.evidence = Array.isArray(p.evidence) ? p.evidence : [];
    return p;
  }

  async create(proposal: SalesProposal): Promise<SalesProposal> {
    await this.db.prepare(insertSql("sales_proposals", PROPOSAL_SPEC)).run(toRow(PROPOSAL_SPEC, proposal));
    return proposal;
  }

  async update(proposal: SalesProposal): Promise<SalesProposal> {
    await this.db.prepare(updateSql("sales_proposals", PROPOSAL_SPEC)).run(toRow(PROPOSAL_SPEC, proposal));
    return proposal;
  }

  async get(id: string): Promise<SalesProposal | null> {
    const row = await this.db.prepare("SELECT * FROM sales_proposals WHERE id = ?").get(id);
    return row ? this.map(row) : null;
  }

  async list(filter: { status?: SalesProposal["status"]; limit?: number } = {}): Promise<SalesProposal[]> {
    const rows = await this.db
      .prepare(
        `SELECT * FROM sales_proposals ${filter.status ? "WHERE status = @status" : ""}
         ORDER BY created_at DESC LIMIT ${clampLimit(filter.limit, 100)}`
      )
      .all(filter.status ? { status: filter.status } : {});
    return rows.map((r) => this.map(r));
  }
}

// ---------------------------------------------------------------------------
// Message threading, integration accounts, AI usage, activity
// ---------------------------------------------------------------------------

const META_SPEC: readonly ColumnSpec[] = [
  ["communicationId", "communication_id", "text"],
  ["threadKey", "thread_key", "text"],
  ["mailboxAccountId", "mailbox_account_id", "text"],
  ["provider", "provider", "text"],
  ["externalId", "external_id", "text"],
  ["externalThreadId", "external_thread_id", "text"],
  ["rfcMessageId", "rfc_message_id", "text"],
  ["createdAt", "created_at", "text"],
];

class SqlMessageMetaRepository implements MessageMetaRepository {
  constructor(private readonly db: SqlClient) {}

  async upsert(meta: MessageMeta): Promise<void> {
    const row = toRow(META_SPEC, meta);
    await this.db
      .prepare(
        insertSql(
          "sales_message_meta",
          META_SPEC,
          `ON CONFLICT (communication_id) DO UPDATE SET thread_key = excluded.thread_key,
             mailbox_account_id = excluded.mailbox_account_id, external_id = excluded.external_id,
             external_thread_id = excluded.external_thread_id, rfc_message_id = excluded.rfc_message_id`
        )
      )
      .run(row);
  }

  async get(communicationId: string): Promise<MessageMeta | null> {
    const row = await this.db.prepare("SELECT * FROM sales_message_meta WHERE communication_id = ?").get(communicationId);
    return row ? fromRow<MessageMeta>(META_SPEC, row as Record<string, unknown>) : null;
  }

  async findByExternal(provider: string, externalId: string): Promise<MessageMeta | null> {
    const row = await this.db
      .prepare("SELECT * FROM sales_message_meta WHERE provider = ? AND external_id = ?")
      .get(provider, externalId);
    return row ? fromRow<MessageMeta>(META_SPEC, row as Record<string, unknown>) : null;
  }

  async listThread(threadKey: string): Promise<MessageMeta[]> {
    const rows = await this.db
      .prepare("SELECT * FROM sales_message_meta WHERE thread_key = ? ORDER BY created_at")
      .all(threadKey);
    return rows.map((r) => fromRow<MessageMeta>(META_SPEC, r as Record<string, unknown>));
  }

  async latestThreadForAddress(address: string): Promise<string | null> {
    const row = (await this.db
      .prepare(
        `SELECT m.thread_key FROM sales_message_meta m JOIN communications c ON c.id = m.communication_id
         WHERE LOWER(c.destination) = LOWER(?) ORDER BY m.created_at DESC LIMIT 1`
      )
      .get(address)) as { thread_key: string } | undefined;
    return row?.thread_key ?? null;
  }
}

const ACCOUNT_SPEC: readonly ColumnSpec[] = [
  ["id", "id", "text"],
  ["provider", "provider", "text"],
  ["accountEmail", "account_email", "text"],
  ["displayName", "display_name", "text"],
  ["externalUserId", "external_user_id", "text"],
  ["encryptedRefreshToken", "encrypted_refresh_token", "text"],
  ["encryptedAccessToken", "encrypted_access_token", "text"],
  ["accessExpiresAt", "access_expires_at", "text"],
  ["scopes", "scopes", "text"],
  ["status", "status", "text"],
  ["lastSyncAt", "last_sync_at", "text"],
  ["syncCursor", "sync_cursor", "text"],
  ["lastError", "last_error", "text"],
  ["metadata", "metadata", "json"],
  ["createdAt", "created_at", "text"],
  ["updatedAt", "updated_at", "text"],
];

class SqlIntegrationAccountRepository implements IntegrationAccountRepository {
  constructor(private readonly db: SqlClient) {}

  private map(row: unknown): IntegrationAccount {
    const a = fromRow<IntegrationAccount>(ACCOUNT_SPEC, row as Record<string, unknown>);
    a.metadata = a.metadata ?? {};
    return a;
  }

  async upsert(account: IntegrationAccount): Promise<IntegrationAccount> {
    // Reconnecting the same mailbox updates its tokens rather than adding a
    // second copy that would poll the same inbox twice.
    const existing = account.externalUserId
      ? await this.db
          .prepare("SELECT * FROM integration_accounts WHERE provider = ? AND external_user_id = ?")
          .get(account.provider, account.externalUserId)
      : await this.db.prepare("SELECT * FROM integration_accounts WHERE id = ?").get(account.id);
    if (existing) {
      const merged = { ...account, id: (existing as { id: string }).id, createdAt: (existing as { created_at: string }).created_at };
      await this.db.prepare(updateSql("integration_accounts", ACCOUNT_SPEC)).run(toRow(ACCOUNT_SPEC, merged));
      return merged;
    }
    await this.db.prepare(insertSql("integration_accounts", ACCOUNT_SPEC)).run(toRow(ACCOUNT_SPEC, account));
    return account;
  }

  async get(id: string): Promise<IntegrationAccount | null> {
    const row = await this.db.prepare("SELECT * FROM integration_accounts WHERE id = ?").get(id);
    return row ? this.map(row) : null;
  }

  async list(provider?: IntegrationProvider): Promise<IntegrationAccount[]> {
    const rows = await this.db
      .prepare(`SELECT * FROM integration_accounts ${provider ? "WHERE provider = ?" : ""} ORDER BY created_at`)
      .all(...(provider ? [provider] : []));
    return rows.map((r) => this.map(r));
  }

  async delete(id: string): Promise<void> {
    await this.db.prepare("DELETE FROM integration_accounts WHERE id = ?").run(id);
  }
}

const USAGE_SPEC: readonly ColumnSpec[] = [
  ["id", "id", "text"],
  ["purpose", "purpose", "text"],
  ["provider", "provider", "text"],
  ["model", "model", "text"],
  ["inputTokens", "input_tokens", "int"],
  ["outputTokens", "output_tokens", "int"],
  ["units", "units", "int"],
  ["costMicros", "cost_micros", "int"],
  ["ok", "ok", "bool"],
  ["error", "error", "text"],
  ["refId", "ref_id", "text"],
  ["createdAt", "created_at", "text"],
];

class SqlAiUsageRepository implements AiUsageRepository {
  constructor(private readonly db: SqlClient) {}

  async record(usage: AiUsageRecord): Promise<void> {
    await this.db.prepare(insertSql("ai_usage", USAGE_SPEC)).run(toRow(USAGE_SPEC, usage));
  }

  async spentSince(since: string): Promise<number> {
    const row = (await this.db
      .prepare("SELECT COALESCE(SUM(cost_micros), 0) AS total FROM ai_usage WHERE created_at >= ?")
      .get(since)) as { total: number | string } | undefined;
    return Number(row?.total ?? 0);
  }

  async callsSince(since: string): Promise<number> {
    const row = (await this.db.prepare("SELECT COUNT(*) AS n FROM ai_usage WHERE created_at >= ?").get(since)) as
      | { n: number | string }
      | undefined;
    return Number(row?.n ?? 0);
  }

  async summarize(since: string): Promise<Array<{ purpose: string; calls: number; costMicros: number }>> {
    const rows = (await this.db
      .prepare(
        `SELECT purpose, COUNT(*) AS calls, COALESCE(SUM(cost_micros), 0) AS cost
         FROM ai_usage WHERE created_at >= ? GROUP BY purpose ORDER BY cost DESC`
      )
      .all(since)) as Array<{ purpose: string; calls: number | string; cost: number | string }>;
    return rows.map((r) => ({ purpose: r.purpose, calls: Number(r.calls), costMicros: Number(r.cost) }));
  }
}

const ACTIVITY_SPEC: readonly ColumnSpec[] = [
  ["id", "id", "text"],
  ["actor", "actor", "text"],
  ["action", "action", "text"],
  ["level", "level", "text"],
  ["subjectType", "subject_type", "text"],
  ["subjectId", "subject_id", "text"],
  ["detail", "detail", "text"],
  ["createdAt", "created_at", "text"],
];

class SqlSalesActivityRepository implements SalesActivityRepository {
  constructor(private readonly db: SqlClient) {}

  async log(entry: SalesActivity): Promise<void> {
    await this.db.prepare(insertSql("sales_activity", ACTIVITY_SPEC)).run(toRow(ACTIVITY_SPEC, entry));
  }

  async list(filter: { actor?: SalesActor; level?: SalesActivity["level"]; limit?: number } = {}): Promise<SalesActivity[]> {
    const clauses: string[] = [];
    const params: Record<string, unknown> = {};
    if (filter.actor) {
      clauses.push("actor = @actor");
      params.actor = filter.actor;
    }
    if (filter.level) {
      clauses.push("level = @level");
      params.level = filter.level;
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = await this.db
      .prepare(`SELECT * FROM sales_activity ${where} ORDER BY created_at DESC LIMIT ${clampLimit(filter.limit, 50)}`)
      .all(params);
    return rows.map((r) => fromRow<SalesActivity>(ACTIVITY_SPEC, r as Record<string, unknown>));
  }
}

// ---------------------------------------------------------------------------
// Leads, read-only
// ---------------------------------------------------------------------------

const LEAD_COLUMNS =
  "id, business_name, industry, city, state, email, phone, website, booking_method, booking_provider, prospect_score, notes";

function mapLead(row: Record<string, unknown>): LeadSnapshot {
  return {
    id: String(row.id),
    businessName: String(row.business_name ?? ""),
    industry: String(row.industry ?? ""),
    city: String(row.city ?? ""),
    state: String(row.state ?? ""),
    email: (row.email as string | null) ?? null,
    phone: (row.phone as string | null) ?? null,
    website: (row.website as string | null) ?? null,
    bookingMethod: (row.booking_method as string | null) ?? null,
    bookingProvider: (row.booking_provider as string | null) ?? null,
    prospectScore: row.prospect_score === null || row.prospect_score === undefined ? null : Number(row.prospect_score),
    notes: (row.notes as string | null) ?? null,
  };
}

class SqlSalesLeadLookup implements SalesLeadLookup {
  constructor(private readonly db: SqlClient) {}

  async findByEmail(email: string): Promise<LeadSnapshot[]> {
    const rows = await this.db
      .prepare(`SELECT ${LEAD_COLUMNS} FROM leads WHERE LOWER(email) = LOWER(?) AND is_duplicate_of IS NULL LIMIT 10`)
      .all(email.trim());
    return rows.map((r) => mapLead(r as Record<string, unknown>));
  }

  async findByPhoneDigits(lastTen: string): Promise<LeadSnapshot[]> {
    const digits = lastTen.replace(/\D/g, "").slice(-10);
    if (digits.length < 7) return [];
    // Phones are stored in whatever format the source used, so narrow by the
    // last four digits in SQL and compare the full digits here.
    const rows = await this.db
      .prepare(`SELECT ${LEAD_COLUMNS} FROM leads WHERE phone LIKE ? AND is_duplicate_of IS NULL LIMIT 200`)
      .all(`%${digits.slice(-4)}%`);
    return rows
      .map((r) => mapLead(r as Record<string, unknown>))
      .filter((lead) => (lead.phone ?? "").replace(/\D/g, "").slice(-10) === digits);
  }

  async get(id: string): Promise<LeadSnapshot | null> {
    const row = await this.db.prepare(`SELECT ${LEAD_COLUMNS} FROM leads WHERE id = ?`).get(id);
    return row ? mapLead(row as Record<string, unknown>) : null;
  }
}

// ---------------------------------------------------------------------------
// Email campaigns
// ---------------------------------------------------------------------------

const CAMPAIGN_SPEC: readonly ColumnSpec[] = [
  ["id", "id", "text"],
  ["name", "name", "text"],
  ["status", "status", "text"],
  ["audience", "audience", "json"],
  ["variants", "variants", "json"],
  ["settings", "settings", "json"],
  ["round", "round", "int"],
  ["previousCampaignId", "previous_campaign_id", "text"],
  ["createdBy", "created_by", "text"],
  ["note", "note", "text"],
  ["report", "report", "json"],
  ["createdAt", "created_at", "text"],
  ["updatedAt", "updated_at", "text"],
  ["startedAt", "started_at", "text"],
  ["finishedAt", "finished_at", "text"],
];

const CAMPAIGN_MESSAGE_SPEC: readonly ColumnSpec[] = [
  ["draftId", "draft_id", "text"],
  ["campaignId", "campaign_id", "text"],
  ["variantKey", "variant_key", "text"],
  ["leadId", "lead_id", "text"],
  ["step", "step", "text"],
  ["followUpOf", "follow_up_of", "text"],
  ["approvedAt", "approved_at", "text"],
  ["approvedBy", "approved_by", "text"],
  ["approvedHash", "approved_hash", "text"],
  ["sentAt", "sent_at", "text"],
  ["error", "error", "text"],
  ["createdAt", "created_at", "text"],
];

class SqlCampaignRepository implements CampaignRepository {
  constructor(private readonly db: SqlClient) {}

  private map(row: unknown): OutreachCampaign {
    const c = fromRow<OutreachCampaign>(CAMPAIGN_SPEC, row as Record<string, unknown>);
    c.variants = Array.isArray(c.variants) ? c.variants : [];
    return c;
  }

  private mapMessage(row: unknown): CampaignMessage {
    return fromRow<CampaignMessage>(CAMPAIGN_MESSAGE_SPEC, row as Record<string, unknown>);
  }

  async create(campaign: OutreachCampaign): Promise<OutreachCampaign> {
    await this.db.prepare(insertSql("sales_campaigns", CAMPAIGN_SPEC)).run(toRow(CAMPAIGN_SPEC, campaign));
    return campaign;
  }

  async update(campaign: OutreachCampaign): Promise<OutreachCampaign> {
    await this.db.prepare(updateSql("sales_campaigns", CAMPAIGN_SPEC)).run(toRow(CAMPAIGN_SPEC, campaign));
    return campaign;
  }

  async get(id: string): Promise<OutreachCampaign | null> {
    const row = await this.db.prepare("SELECT * FROM sales_campaigns WHERE id = ?").get(id);
    return row ? this.map(row) : null;
  }

  async list(filter: { status?: EmailCampaignStatus | EmailCampaignStatus[]; limit?: number } = {}): Promise<OutreachCampaign[]> {
    const params: Record<string, unknown> = {};
    const statuses = filter.status === undefined ? [] : Array.isArray(filter.status) ? filter.status : [filter.status];
    const where = statuses.length ? `WHERE status IN (${inList(statuses, params, "s")})` : "";
    const rows = await this.db
      .prepare(`SELECT * FROM sales_campaigns ${where} ORDER BY created_at DESC LIMIT ${clampLimit(filter.limit, 100)}`)
      .all(params);
    return rows.map((r) => this.map(r));
  }

  async addMessage(message: CampaignMessage): Promise<CampaignMessage> {
    await this.db.prepare(insertSql("sales_campaign_messages", CAMPAIGN_MESSAGE_SPEC)).run(toRow(CAMPAIGN_MESSAGE_SPEC, message));
    return message;
  }

  async updateMessage(message: CampaignMessage): Promise<CampaignMessage> {
    await this.db
      .prepare(updateSql("sales_campaign_messages", CAMPAIGN_MESSAGE_SPEC, "draft_id"))
      .run(toRow(CAMPAIGN_MESSAGE_SPEC, message));
    return message;
  }

  async getMessage(draftId: string): Promise<CampaignMessage | null> {
    const row = await this.db.prepare("SELECT * FROM sales_campaign_messages WHERE draft_id = ?").get(draftId);
    return row ? this.mapMessage(row) : null;
  }

  async listMessages(campaignId: string): Promise<CampaignMessage[]> {
    const rows = await this.db
      .prepare("SELECT * FROM sales_campaign_messages WHERE campaign_id = ? ORDER BY created_at, draft_id")
      .all(campaignId);
    return rows.map((r) => this.mapMessage(r));
  }

  async messagesForLead(leadId: string): Promise<CampaignMessage[]> {
    const rows = await this.db
      .prepare("SELECT * FROM sales_campaign_messages WHERE lead_id = ? ORDER BY created_at DESC")
      .all(leadId);
    return rows.map((r) => this.mapMessage(r));
  }

  async listQueued(limit: number): Promise<CampaignMessage[]> {
    const rows = await this.db
      .prepare(
        `SELECT * FROM sales_campaign_messages WHERE approved_at IS NOT NULL AND sent_at IS NULL AND error IS NULL
         ORDER BY approved_at, created_at LIMIT ${clampLimit(limit, 50)}`
      )
      .all();
    return rows.map((r) => this.mapMessage(r));
  }

  async countSentSince(since: string): Promise<number> {
    const row = (await this.db.prepare("SELECT COUNT(*) AS n FROM sales_campaign_messages WHERE sent_at >= ?").get(since)) as
      | { n: number | string }
      | undefined;
    return Number(row?.n ?? 0);
  }

  async listAwaitingFollowUp(before: string, limit: number): Promise<CampaignMessage[]> {
    const rows = await this.db
      .prepare(
        `SELECT m.* FROM sales_campaign_messages m
         WHERE m.step = 'first' AND m.sent_at IS NOT NULL AND m.sent_at < @before
           AND NOT EXISTS (SELECT 1 FROM sales_campaign_messages f WHERE f.follow_up_of = m.draft_id)
         ORDER BY m.sent_at LIMIT ${clampLimit(limit, 50)}`
      )
      .all({ before });
    return rows.map((r) => this.mapMessage(r));
  }
}

export function createSalesRepositories(db: SqlClient): SalesRepositories {
  return {
    training: new SqlTrainingRepository(db),
    techniques: new SqlTechniqueRepository(db),
    product: new SqlProductKnowledgeRepository(db),
    jobs: new SqlSalesJobRepository(db),
    drafts: new SqlDraftRepository(db),
    outcomes: new SqlOutcomeRepository(db),
    optOuts: new SqlOptOutRepository(db),
    proposals: new SqlProposalRepository(db),
    messageMeta: new SqlMessageMetaRepository(db),
    integrations: new SqlIntegrationAccountRepository(db),
    aiUsage: new SqlAiUsageRepository(db),
    activity: new SqlSalesActivityRepository(db),
    leads: new SqlSalesLeadLookup(db),
    submissions: new SqlTeachSubmissionRepository(db),
    campaigns: new SqlCampaignRepository(db),
  };
}
