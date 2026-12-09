import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { defaultDbPath, findRepoRoot, isDemoReadOnly } from "./paths";
import { DEMO_DB_BASE64 } from "./demoDbData";

let sharedDb: Database.Database | null = null;

/**
 * Materializes the base64-embedded demo database to a real file on disk so
 * better-sqlite3 can open it. /tmp is the one place guaranteed writable in a
 * Vercel serverless function even though the rest of the filesystem is
 * read-only at request time; the write only happens once per warm instance.
 *
 * The snapshot may predate tables added since it was generated (the Sales AI
 * tables, for instance). Before it is opened read-only, the current schema is
 * applied to the /tmp copy: CREATE TABLE IF NOT EXISTS and additive columns
 * only, so the demo data is untouched and new pages see empty tables instead
 * of crashing on "no such table". A marker file records that this copy has
 * been prepared, so it is not redone on every cold start in a warm instance.
 */
function materializeDemoDb(): string {
  const tmpPath = path.join(os.tmpdir(), "market-outreach-demo.db");
  const buffer = Buffer.from(DEMO_DB_BASE64, "base64");
  const marker = `${tmpPath}.prepared-${buffer.length}-${SCHEMA_REVISION}`;
  if (!fs.existsSync(tmpPath) || !fs.existsSync(marker)) {
    fs.writeFileSync(tmpPath, buffer);
    const writable = new Database(tmpPath);
    try {
      // Statement by statement: the snapshot can lack columns that later
      // indexes refer to, and one such index must not stop new tables from
      // being created. Comments are stripped first (they may contain ";").
      const schema = fs
        .readFileSync(path.join(findRepoRoot(), "packages", "db", "src", "schema.sql"), "utf-8")
        .replace(/--[^\n]*/g, "");
      for (const statement of schema.split(";")) {
        if (!statement.trim()) continue;
        try {
          writable.exec(statement);
        } catch {
          // Skipped: an index or object the old snapshot cannot support.
        }
      }
      applyAdditiveMigrations(writable);
    } finally {
      writable.close();
    }
    fs.writeFileSync(marker, "");
  }
  return tmpPath;
}

/**
 * Columns added to existing tables after the initial schema shipped.
 *
 * schema.sql uses CREATE TABLE IF NOT EXISTS, which is a no-op against a
 * database that already has the table — so a new column declared there never
 * reaches an existing file. Rather than requiring a wipe (destructive, and it
 * would throw away the committed demo snapshot), each new column is also
 * listed here and added with ALTER TABLE when missing.
 *
 * Additive only: never drop, rename, or retype a column here.
 */
const ADDITIVE_COLUMNS: Array<{ table: string; column: string; definition: string }> = [
  { table: "mock_crm_records", column: "external_org_id", definition: "TEXT" },
  { table: "mock_crm_records", column: "external_person_id", definition: "TEXT" },
  { table: "mock_crm_records", column: "external_deal_id", definition: "TEXT" },
  { table: "leads", column: "link_in_bio_url", definition: "TEXT" },
  { table: "leads", column: "detected_links", definition: "TEXT NOT NULL DEFAULT '[]'" },
  { table: "leads", column: "service_area", definition: "TEXT" },
  { table: "leads", column: "location_confidence", definition: "TEXT NOT NULL DEFAULT 'UNKNOWN'" },
  { table: "leads", column: "location_evidence", definition: "TEXT NOT NULL DEFAULT '[]'" },
  { table: "leads", column: "external_id", definition: "TEXT" },
  { table: "leads", column: "source_confidence", definition: "REAL" },
  { table: "leads", column: "latitude", definition: "REAL" },
  { table: "leads", column: "longitude", definition: "REAL" },
  { table: "leads", column: "website_checked_at", definition: "TEXT" },
  { table: "leads", column: "analysis_version", definition: "INTEGER" },
  { table: "leads", column: "directory_checked_at", definition: "TEXT" },
  { table: "leads", column: "verified_by", definition: "TEXT" },
  { table: "leads", column: "verified_at", definition: "TEXT" },
  { table: "sales_drafts", column: "context", definition: "TEXT NOT NULL DEFAULT '{}'" },
  // "Teach your AI" redesign — links items to the message they came from, and
  // records how a lesson compares with approved knowledge.
  { table: "sales_training_sources", column: "submission_id", definition: "TEXT" },
  { table: "sales_training_items", column: "submission_id", definition: "TEXT" },
  { table: "sales_techniques", column: "relation", definition: "TEXT NOT NULL DEFAULT 'new'" },
  { table: "sales_techniques", column: "related_technique_id", definition: "TEXT" },
  { table: "sales_techniques", column: "relation_note", definition: "TEXT" },
  { table: "sales_techniques", column: "submission_id", definition: "TEXT" },
  { table: "sales_techniques", column: "revision", definition: "INTEGER NOT NULL DEFAULT 1" },
];

/**
 * Indexes on columns added above. They cannot live in schema.sql: on an older
 * database the CREATE INDEX would run before ALTER TABLE adds the column.
 */
const ADDITIVE_INDEXES: string[] = [
  "CREATE INDEX IF NOT EXISTS idx_sales_training_items_submission ON sales_training_items(submission_id)",
  "CREATE INDEX IF NOT EXISTS idx_sales_techniques_submission ON sales_techniques(submission_id)",
];

/** Changes when the schema or the additive list changes, so a cached demo copy is prepared again. */
const SCHEMA_REVISION = `${ADDITIVE_COLUMNS.length}.${ADDITIVE_INDEXES.length}`;

function applyAdditiveMigrations(db: Database.Database): void {
  for (const { table, column, definition } of ADDITIVE_COLUMNS) {
    const existing = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (existing.length === 0) continue; // table not created yet — schema.sql owns it
    if (existing.some((c) => c.name === column)) continue;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
  for (const statement of ADDITIVE_INDEXES) db.exec(statement);
}

/**
 * Opens (or reuses) the SQLite connection and ensures the schema exists.
 * In DEMO_READ_ONLY mode (public Vercel deploy), opens a copy of the
 * embedded demo database read-only instead — unless SEED_DB_PATH is also
 * set, which means this is the build-time seeding step generating that
 * snapshot and needs a normal read-write connection. See paths.ts.
 */
export function getDb(dbPath: string = defaultDbPath()): Database.Database {
  if (sharedDb) return sharedDb;

  const readonly = isDemoReadOnly() && !process.env.SEED_DB_PATH;
  const resolvedPath = readonly ? materializeDemoDb() : dbPath;
  const db = new Database(resolvedPath, readonly ? { readonly: true, fileMustExist: true } : undefined);

  if (!readonly) {
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");

    // Resolved from the repo root rather than __dirname — bundlers (e.g. Next.js's
    // server build) rewrite __dirname for compiled chunks, which breaks a relative
    // lookup of the non-JS schema.sql asset.
    const schemaPath = path.join(findRepoRoot(), "packages", "db", "src", "schema.sql");
    const schema = fs.readFileSync(schemaPath, "utf-8");
    db.exec(schema);
    applyAdditiveMigrations(db);
  }

  sharedDb = db;
  return db;
}

/** Closes the shared connection — used by scripts that need a clean handle (e.g. reset-db). */
export function closeDb(): void {
  if (sharedDb) {
    sharedDb.close();
    sharedDb = null;
  }
}
