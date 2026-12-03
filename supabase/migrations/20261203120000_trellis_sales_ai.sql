-- Trellis Sales AI. Mirrors the block at the end of packages/db/src/schema.sql.
-- Idempotent: every statement is IF NOT EXISTS, so re-running is harmless.

-- ===========================================================================
-- Trellis Sales AI
--
-- Two agents share these tables. The Sales Training Agent fills the knowledge
-- base from training sources; the Sales Response Agent reads it to draft
-- replies. TEXT/INTEGER only, like everything above, so one body is valid in
-- SQLite and Postgres. JSON columns are TEXT, parsed at the repository edge.
-- Embeddings are JSON arrays of numbers (see knowledge/retrieval.ts for why).
-- ===========================================================================

-- Where training material comes from: an Instagram account, a single post,
-- an upload, or a note typed in by hand.
CREATE TABLE IF NOT EXISTS sales_training_sources (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  label TEXT NOT NULL,
  url TEXT,
  instagram_username TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  -- Owner has confirmed they may download this account's media for transcription.
  allow_media_download INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  last_checked_at TEXT,
  last_success_at TEXT,
  last_error TEXT,
  items_found INTEGER NOT NULL DEFAULT 0,
  items_processed INTEGER NOT NULL DEFAULT 0,
  items_failed INTEGER NOT NULL DEFAULT 0,
  notes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sales_sources_ig_user
  ON sales_training_sources(kind, instagram_username);

-- One piece of content: a post, a reel, an uploaded video, a document.
-- dedupe_key is what stops the same post or file being learned twice.
CREATE TABLE IF NOT EXISTS sales_training_items (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  dedupe_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  title TEXT,
  external_id TEXT,
  permalink TEXT,
  caption TEXT,
  media_type TEXT,
  media_url TEXT,
  storage_path TEXT,
  mime_type TEXT,
  size_bytes INTEGER,
  published_at TEXT,
  transcript TEXT,
  visual_notes TEXT,
  extracted_text TEXT,
  content_hash TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  coverage TEXT NOT NULL DEFAULT 'unknown',
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  techniques_created INTEGER NOT NULL DEFAULT 0,
  metadata TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  processed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_sales_items_source ON sales_training_items(source_id, created_at);
CREATE INDEX IF NOT EXISTS idx_sales_items_status ON sales_training_items(status);
CREATE INDEX IF NOT EXISTS idx_sales_items_hash ON sales_training_items(content_hash);

-- The sales knowledge base. Nothing here is used to answer a customer until
-- the owner has approved it.
CREATE TABLE IF NOT EXISTS sales_techniques (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  explanation TEXT NOT NULL DEFAULT '',
  why_it_works TEXT NOT NULL DEFAULT '',
  example_objection TEXT NOT NULL DEFAULT '',
  recommended_response TEXT NOT NULL DEFAULT '',
  alternative_responses TEXT NOT NULL DEFAULT '[]',
  when_to_use TEXT NOT NULL DEFAULT '',
  when_not_to_use TEXT NOT NULL DEFAULT '',
  channels TEXT NOT NULL DEFAULT '[]',
  tags TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'pending_review',
  origin TEXT NOT NULL DEFAULT 'extracted',
  source_id TEXT,
  source_item_id TEXT,
  source_label TEXT,
  source_url TEXT,
  source_excerpt TEXT,
  content_hash TEXT NOT NULL,
  embedding TEXT,
  embedding_model TEXT,
  times_used INTEGER NOT NULL DEFAULT 0,
  times_approved INTEGER NOT NULL DEFAULT 0,
  times_edited INTEGER NOT NULL DEFAULT 0,
  times_rejected INTEGER NOT NULL DEFAULT 0,
  replies INTEGER NOT NULL DEFAULT 0,
  positive_replies INTEGER NOT NULL DEFAULT 0,
  meetings_booked INTEGER NOT NULL DEFAULT 0,
  demos_booked INTEGER NOT NULL DEFAULT 0,
  conversions INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  reviewed_at TEXT,
  reviewed_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_sales_techniques_status ON sales_techniques(status, category);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sales_techniques_hash ON sales_techniques(content_hash);

-- Trellis product facts. The response agent may only state what is here.
CREATE TABLE IF NOT EXISTS product_knowledge (
  id TEXT PRIMARY KEY,
  section TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  version INTEGER NOT NULL DEFAULT 1,
  embedding TEXT,
  embedding_model TEXT,
  updated_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_product_knowledge_section ON product_knowledge(section, status);

-- Every previous wording of a product fact, so an edit can always be traced.
CREATE TABLE IF NOT EXISTS product_knowledge_history (
  id TEXT PRIMARY KEY,
  entry_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  section TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL,
  changed_by TEXT,
  changed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_product_history_entry ON product_knowledge_history(entry_id, version);

-- Background work: importing, transcription, extraction, embedding, mailbox
-- polling, draft generation. Claimed with a lease so two cron ticks cannot
-- run the same job, retried with backoff, and deduplicated by key.
CREATE TABLE IF NOT EXISTS sales_jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'queued',
  priority INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 4,
  run_after TEXT NOT NULL,
  locked_until TEXT,
  locked_by TEXT,
  dedupe_key TEXT,
  last_error TEXT,
  result TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_sales_jobs_due ON sales_jobs(status, run_after, priority);
CREATE INDEX IF NOT EXISTS idx_sales_jobs_dedupe ON sales_jobs(dedupe_key, status);

-- AI drafts awaiting the owner, and everything needed to judge them.
CREATE TABLE IF NOT EXISTS sales_drafts (
  id TEXT PRIMARY KEY,
  communication_id TEXT,
  inbound_communication_id TEXT,
  thread_key TEXT,
  lead_id TEXT,
  channel TEXT NOT NULL,
  recipient TEXT NOT NULL,
  recipient_name TEXT,
  business_name TEXT,
  mailbox_account_id TEXT,
  subject TEXT,
  body TEXT NOT NULL,
  original_body TEXT NOT NULL,
  intent TEXT,
  sentiment TEXT,
  objections TEXT NOT NULL DEFAULT '[]',
  buying_signals TEXT NOT NULL DEFAULT '[]',
  opt_out INTEGER NOT NULL DEFAULT 0,
  next_action TEXT,
  explanation TEXT,
  techniques_used TEXT NOT NULL DEFAULT '[]',
  product_facts_used TEXT NOT NULL DEFAULT '[]',
  warnings TEXT NOT NULL DEFAULT '[]',
  generator TEXT NOT NULL,
  model TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  feedback TEXT,
  feedback_note TEXT,
  revision_of TEXT,
  revision_instruction TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  decided_at TEXT,
  context TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_sales_drafts_status ON sales_drafts(status, created_at);
CREATE INDEX IF NOT EXISTS idx_sales_drafts_lead ON sales_drafts(lead_id);
CREATE INDEX IF NOT EXISTS idx_sales_drafts_inbound ON sales_drafts(inbound_communication_id);

-- Which conversation a message belongs to, and which mailbox it lives in.
-- Kept beside communications rather than in it, so the Communications Centre's
-- table and repository stay exactly as they were.
CREATE TABLE IF NOT EXISTS sales_message_meta (
  communication_id TEXT PRIMARY KEY,
  thread_key TEXT NOT NULL,
  mailbox_account_id TEXT,
  provider TEXT NOT NULL,
  external_id TEXT,
  external_thread_id TEXT,
  rfc_message_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sales_meta_thread ON sales_message_meta(thread_key);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sales_meta_external ON sales_message_meta(provider, external_id);

-- What happened after a message: a reply, a meeting, a sale.
CREATE TABLE IF NOT EXISTS sales_outcomes (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  lead_id TEXT,
  thread_key TEXT,
  draft_id TEXT,
  communication_id TEXT,
  channel TEXT,
  industry TEXT,
  technique_ids TEXT NOT NULL DEFAULT '[]',
  recorded_by TEXT NOT NULL,
  notes TEXT,
  occurred_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sales_outcomes_kind ON sales_outcomes(kind, occurred_at);
CREATE INDEX IF NOT EXISTS idx_sales_outcomes_lead ON sales_outcomes(lead_id);

-- People who said stop. Checked before drafting and again before sending.
CREATE TABLE IF NOT EXISTS contact_opt_outs (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL,
  address TEXT NOT NULL,
  lead_id TEXT,
  reason TEXT NOT NULL,
  source_communication_id TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_opt_outs_address ON contact_opt_outs(channel, address);

-- Suggestions the system makes from evidence. Never applied without review.
CREATE TABLE IF NOT EXISTS sales_proposals (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  target_id TEXT,
  title TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  rationale TEXT NOT NULL,
  evidence TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_sales_proposals_status ON sales_proposals(status, created_at);

-- Connected accounts: Gmail, Outlook, Instagram. Tokens are AES-256-GCM
-- encrypted with SALES_TOKEN_ENCRYPTION_KEY before they reach this table.
CREATE TABLE IF NOT EXISTS integration_accounts (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  account_email TEXT,
  display_name TEXT,
  external_user_id TEXT,
  encrypted_refresh_token TEXT,
  encrypted_access_token TEXT,
  access_expires_at TEXT,
  scopes TEXT,
  status TEXT NOT NULL DEFAULT 'connected',
  last_sync_at TEXT,
  sync_cursor TEXT,
  last_error TEXT,
  metadata TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_integration_accounts_identity
  ON integration_accounts(provider, external_user_id);

-- Every paid AI call, with its estimated cost, so a monthly cap can be enforced.
-- cost_micros is millionths of a dollar as an INTEGER, never a float.
CREATE TABLE IF NOT EXISTS ai_usage (
  id TEXT PRIMARY KEY,
  purpose TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  units INTEGER NOT NULL DEFAULT 0,
  cost_micros INTEGER NOT NULL DEFAULT 0,
  ok INTEGER NOT NULL DEFAULT 1,
  error TEXT,
  ref_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_usage_created ON ai_usage(created_at);

-- What both agents did, in order, for the activity panels.
CREATE TABLE IF NOT EXISTS sales_activity (
  id TEXT PRIMARY KEY,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  level TEXT NOT NULL DEFAULT 'info',
  subject_type TEXT,
  subject_id TEXT,
  detail TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sales_activity_created ON sales_activity(created_at);

-- Same posture as 20260823072817_lock_down_postgrest_access.sql: the app talks
-- to Postgres over its own server-side connection, so the PostgREST surface is
-- closed completely. RLS on with no policies denies anon and authenticated.
ALTER TABLE public.sales_training_sources   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_training_items     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_techniques         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.product_knowledge        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.product_knowledge_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_jobs               ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_drafts             ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_message_meta       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_outcomes           ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contact_opt_outs         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_proposals          ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.integration_accounts     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_usage                 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_activity           ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon, authenticated;
