-- "Teach your AI" redesign of Sales AI training.
--
-- Additive only: new nullable or defaulted columns and two new tables. No
-- existing row, column or table is changed or removed, and every existing
-- technique keeps its status (approved techniques stay active).

ALTER TABLE sales_training_sources ADD COLUMN IF NOT EXISTS submission_id TEXT;
ALTER TABLE sales_training_items ADD COLUMN IF NOT EXISTS submission_id TEXT;
ALTER TABLE sales_techniques ADD COLUMN IF NOT EXISTS relation TEXT NOT NULL DEFAULT 'new';
ALTER TABLE sales_techniques ADD COLUMN IF NOT EXISTS related_technique_id TEXT;
ALTER TABLE sales_techniques ADD COLUMN IF NOT EXISTS relation_note TEXT;
ALTER TABLE sales_techniques ADD COLUMN IF NOT EXISTS submission_id TEXT;
ALTER TABLE sales_techniques ADD COLUMN IF NOT EXISTS revision INTEGER NOT NULL DEFAULT 1;

CREATE INDEX IF NOT EXISTS idx_sales_training_items_submission ON sales_training_items(submission_id);
CREATE INDEX IF NOT EXISTS idx_sales_techniques_submission ON sales_techniques(submission_id);

CREATE TABLE IF NOT EXISTS sales_teach_submissions (
  id TEXT PRIMARY KEY,
  message TEXT NOT NULL DEFAULT '',
  attachments TEXT NOT NULL DEFAULT '[]',
  recognised TEXT NOT NULL DEFAULT '[]',
  problems TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'processing',
  items_discovered INTEGER NOT NULL DEFAULT 0,
  items_processed INTEGER NOT NULL DEFAULT 0,
  items_skipped INTEGER NOT NULL DEFAULT 0,
  items_failed INTEGER NOT NULL DEFAULT 0,
  items_need_input INTEGER NOT NULL DEFAULT 0,
  lessons_created INTEGER NOT NULL DEFAULT 0,
  discoveries_pending INTEGER NOT NULL DEFAULT 0,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_sales_teach_submissions_created ON sales_teach_submissions(created_at);

CREATE TABLE IF NOT EXISTS sales_technique_revisions (
  id TEXT PRIMARY KEY,
  technique_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  change_kind TEXT NOT NULL,
  note TEXT,
  snapshot TEXT NOT NULL DEFAULT '{}',
  changed_by TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sales_technique_revisions_technique ON sales_technique_revisions(technique_id, revision);

-- Same lockdown as the other Sales AI tables: only the server (service role)
-- can read or write them.
ALTER TABLE sales_teach_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_technique_revisions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON sales_teach_submissions FROM anon, authenticated;
REVOKE ALL ON sales_technique_revisions FROM anon, authenticated;
