-- Prospecting system skeleton schema. SQLite, single local file, fake data only.
-- This is an internal research/scoring store — it is NOT a CRM. See mock_crm_records
-- for the seam that previews how qualified leads would later flow into a real CRM.

CREATE TABLE IF NOT EXISTS campaigns (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  city TEXT NOT NULL,
  industry TEXT NOT NULL,
  status TEXT NOT NULL,
  batch_size INTEGER NOT NULL,
  priority INTEGER NOT NULL,
  target_lead_count INTEGER NOT NULL,
  filters TEXT NOT NULL DEFAULT '[]',
  source_command TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  completed_at TEXT
);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id),
  city TEXT NOT NULL,
  industry TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  status TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jobs_campaign ON jobs(campaign_id);
CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
CREATE INDEX IF NOT EXISTS idx_jobs_city_industry ON jobs(city, industry);

CREATE TABLE IF NOT EXISTS leads (
  id TEXT PRIMARY KEY,
  business_name TEXT NOT NULL,
  industry TEXT NOT NULL,
  address TEXT NOT NULL,
  city TEXT NOT NULL,
  state TEXT NOT NULL,
  zip TEXT NOT NULL,
  phone TEXT,
  email TEXT,
  website TEXT,
  website_status TEXT NOT NULL,
  website_quality TEXT NOT NULL,
  online_booking_status TEXT NOT NULL,
  booking_provider TEXT,
  booking_method TEXT NOT NULL,
  staff_count INTEGER,
  staff_count_confidence TEXT NOT NULL,
  rating REAL,
  review_count INTEGER,
  instagram TEXT,
  facebook TEXT,
  social_activity TEXT NOT NULL,
  location_count INTEGER,
  services TEXT NOT NULL DEFAULT '[]',
  prospect_score INTEGER,
  score_breakdown TEXT NOT NULL DEFAULT '[]',
  score_reason TEXT,
  data_confidence TEXT NOT NULL,
  discovery_source TEXT NOT NULL,
  external_id TEXT,
  source_confidence REAL,
  latitude REAL,
  longitude REAL,
  website_checked_at TEXT,
  -- Which version of the research method produced the current answers.
  -- Null predates versioning; anything below the current version is held back
  -- from the working list rather than ranked beside freshly-researched leads.
  analysis_version INTEGER,
  -- When the booking platforms were last searched for this business. Its own
  -- column so the directory queue can tell "never looked up" from "looked up
  -- and still not found", which date_last_researched cannot express.
  directory_checked_at TEXT,
  -- Who last checked this business by hand, and when. A person's answer
  -- outranks every automated one permanently, so every queue skips a row with
  -- verified_at set.
  verified_by TEXT,
  verified_at TEXT,
  date_discovered TEXT NOT NULL,
  date_last_researched TEXT,
  research_status TEXT NOT NULL,
  qualification_status TEXT NOT NULL,
  pipeline_stage TEXT NOT NULL,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id),
  job_id TEXT NOT NULL REFERENCES jobs(id),
  is_duplicate_of TEXT,
  stages_completed TEXT NOT NULL DEFAULT '[]',
  link_in_bio_url TEXT,
  detected_links TEXT NOT NULL DEFAULT '[]',
  service_area TEXT,
  location_confidence TEXT NOT NULL DEFAULT 'UNKNOWN',
  location_evidence TEXT NOT NULL DEFAULT '[]',
  notes TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_leads_campaign ON leads(campaign_id);
CREATE INDEX IF NOT EXISTS idx_leads_city_industry ON leads(city, industry);
CREATE INDEX IF NOT EXISTS idx_leads_score ON leads(prospect_score);
CREATE INDEX IF NOT EXISTS idx_leads_qualification ON leads(qualification_status);
-- Re-importing a source must update rather than duplicate, and that lookup runs
-- once per row across tens of thousands of rows.
CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_external_id ON leads(external_id) WHERE external_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_leads_state ON leads(state);
CREATE INDEX IF NOT EXISTS idx_leads_zip ON leads(zip);
-- Reports are always scoped to a period, so every one of them filters on this.
CREATE INDEX IF NOT EXISTS idx_leads_discovered ON leads(date_discovered);
-- The Website Analyst's work queue: sites nobody has read, best prospects first.
-- Carries the tiebreak column so ORDER BY score can stop at the LIMIT rather
-- than sorting every matching row. See the note in leadsRepo.list().
CREATE INDEX IF NOT EXISTS idx_leads_awaiting_check ON leads(website_checked_at, prospect_score, id);
CREATE INDEX IF NOT EXISTS idx_leads_score_id ON leads(prospect_score, id);
-- The two research queues, both drained oldest-first. Keyed on the timestamp
-- the work itself writes, not on score: leads stay in these queues after being
-- processed, so a score ordering hands back the same top rows on every run and
-- nothing behind them ever moves.
CREATE INDEX IF NOT EXISTS idx_leads_recheck_oldest ON leads(website_checked_at, id);
CREATE INDEX IF NOT EXISTS idx_leads_directory_queue ON leads(directory_checked_at, id);

CREATE TABLE IF NOT EXISTS mock_crm_records (
  id TEXT PRIMARY KEY,
  lead_id TEXT NOT NULL REFERENCES leads(id),
  stage TEXT NOT NULL,
  synced_at TEXT NOT NULL,
  external_crm_name TEXT NOT NULL,
  -- Ids the CRM assigned. These are what make a re-sync an update rather than
  -- a duplicate, and what a stage update actually addresses.
  external_org_id TEXT,
  external_person_id TEXT,
  external_deal_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_crm_lead ON mock_crm_records(lead_id);

CREATE TABLE IF NOT EXISTS outreach_log (
  id TEXT PRIMARY KEY,
  lead_id TEXT NOT NULL REFERENCES leads(id),
  channel TEXT NOT NULL,
  status TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  note TEXT NOT NULL
);

-- Phase 2: hybrid AI prospecting team. Agent *identity* is config-driven
-- (config/agents.json), not stored here — this is only the append-only
-- record of what each agent persona actually did, which is also how each
-- agent's live "status" / "current task" get derived (no separate mutable
-- agent-state to fall out of sync).
CREATE TABLE IF NOT EXISTS agent_activity (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  campaign_id TEXT REFERENCES campaigns(id),
  job_id TEXT REFERENCES jobs(id),
  lead_id TEXT REFERENCES leads(id),
  action TEXT NOT NULL,
  summary TEXT NOT NULL,
  level TEXT NOT NULL DEFAULT 'info',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_activity_agent ON agent_activity(agent_id, created_at);
CREATE INDEX IF NOT EXISTS idx_agent_activity_campaign ON agent_activity(campaign_id);

-- Formalizes what was previously only job.status = 'human_review'.
CREATE TABLE IF NOT EXISTS human_review_items (
  id TEXT PRIMARY KEY,
  job_id TEXT REFERENCES jobs(id),
  lead_id TEXT REFERENCES leads(id),
  agent_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_human_review_status ON human_review_items(status);

-- One row per scoring pass (the Qualifier scores a lead once per job run).
-- leads.prospect_score/score_breakdown/etc. stay the fast-access current
-- value; this is the history/audit trail, and the seam for re-scoring
-- history once scoring-config weights change.
CREATE TABLE IF NOT EXISTS score_results (
  id TEXT PRIMARY KEY,
  lead_id TEXT NOT NULL REFERENCES leads(id),
  score INTEGER NOT NULL,
  breakdown TEXT NOT NULL DEFAULT '[]',
  confidence TEXT NOT NULL,
  confidence_reason TEXT NOT NULL,
  score_reason TEXT NOT NULL,
  scoring_config_version INTEGER NOT NULL,
  scored_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_score_results_lead ON score_results(lead_id);

-- Dashboard authentication. Separate from everything above: this is about who
-- may look at the prospecting data, not about the data itself.
-- The deployed demo opens this database read-only, so a bootstrap admin can
-- also be supplied via ADMIN_EMAIL/ADMIN_PASSWORD_HASH environment variables
-- and login still works with no write. See packages/core/src/auth/session.ts.
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_login_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(lower(email));

-- Only the SHA-256 hash of a reset token is stored; the raw token exists only
-- in the emailed link. used_at makes a token single-use.
CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  token_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reset_tokens_hash ON password_reset_tokens(token_hash);

-- ===========================================================================
-- AI Manager (see supabase/migrations/20260824090000_ai_manager.sql — kept
-- deliberately identical; these tables use only TEXT/INTEGER so one body is
-- valid in both dialects).
-- ===========================================================================
-- ---------------------------------------------------------------------------
-- Conversations — what the owner said, and what the Manager said back.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS manager_conversations (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  -- When set, the conversation is "focused" on one employee, so follow-up
  -- instructions without an explicit target route to them ("let me talk to
  -- the Scout" ... "you're finding too many chains").
  focus_agent_id TEXT,
  started_at TEXT NOT NULL,
  last_message_at TEXT NOT NULL,
  ended_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_conversations_last_message ON manager_conversations(last_message_at);

CREATE TABLE IF NOT EXISTS manager_messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES manager_conversations(id),
  -- 'owner'   — what the human said
  -- 'manager' — the Manager replying
  -- 'agent'   — the Manager relaying an employee's voice (agent_id says which)
  -- 'system'  — a state change worth showing in the transcript
  role TEXT NOT NULL,
  agent_id TEXT,
  content TEXT NOT NULL,
  -- Which intent the brain resolved this to, and which brain resolved it.
  -- Kept so a wrong route can be diagnosed after the fact.
  intent TEXT,
  brain TEXT,
  -- JSON array of {tool, params, status} for what this turn actually ran.
  tool_calls TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_conversation ON manager_messages(conversation_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_created ON manager_messages(created_at);

-- ---------------------------------------------------------------------------
-- Instructions — the owner's standing and one-off orders to an employee.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS agent_instructions (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  instruction TEXT NOT NULL,
  -- 'permanent' — a standing rule, active until superseded or revoked
  -- 'temporary' — applies until expires_at (and/or to one campaign only)
  scope TEXT NOT NULL,
  -- 'active' | 'superseded' | 'revoked' | 'expired'
  status TEXT NOT NULL DEFAULT 'active',
  -- A machine-applicable effect, as JSON, when the instruction was recognized
  -- as one the pipeline can genuinely enforce. NULL means advisory: recorded
  -- and shown to the employee, but not automatically applied. The distinction
  -- is surfaced in the UI rather than glossed over — an instruction that
  -- silently does nothing would be worse than no instruction at all.
  effect TEXT,
  effect_kind TEXT,
  -- Why the owner asked for it, when they said. Answers "why did we change
  -- this rule?" months later.
  rationale TEXT,
  -- Provenance, so every rule traces back to the sentence that created it.
  source TEXT NOT NULL DEFAULT 'manager_conversation',
  conversation_id TEXT REFERENCES manager_conversations(id),
  message_id TEXT REFERENCES manager_messages(id),
  created_by TEXT NOT NULL DEFAULT 'owner',
  -- Version chain: a new instruction that replaces an old one points back at
  -- it, and the old row is marked superseded rather than edited or deleted.
  version INTEGER NOT NULL DEFAULT 1,
  supersedes_id TEXT,
  superseded_by_id TEXT,
  -- Temporary-scope binding.
  campaign_id TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL,
  revoked_at TEXT,
  revoked_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_instructions_agent ON agent_instructions(agent_id, status);
CREATE INDEX IF NOT EXISTS idx_instructions_created ON agent_instructions(created_at);
CREATE INDEX IF NOT EXISTS idx_instructions_campaign ON agent_instructions(campaign_id);

-- ---------------------------------------------------------------------------
-- Actions — every tool the Manager ran, including the ones it asked about
-- first and the ones that were refused.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS manager_actions (
  id TEXT PRIMARY KEY,
  conversation_id TEXT REFERENCES manager_conversations(id),
  message_id TEXT REFERENCES manager_messages(id),
  agent_id TEXT,
  tool TEXT NOT NULL,
  params TEXT NOT NULL DEFAULT '{}',
  -- 'low' runs immediately; 'medium' and 'high' need the owner to confirm.
  risk TEXT NOT NULL DEFAULT 'low',
  -- 'pending_approval' | 'approved' | 'rejected' | 'running' | 'succeeded' | 'failed'
  status TEXT NOT NULL,
  -- What the Manager said it was going to do, captured BEFORE it ran, so an
  -- approval record shows what was actually approved.
  intent_summary TEXT NOT NULL DEFAULT '',
  result_summary TEXT,
  error TEXT,
  requested_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT,
  started_at TEXT,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_actions_status ON manager_actions(status);
CREATE INDEX IF NOT EXISTS idx_actions_requested ON manager_actions(requested_at);
CREATE INDEX IF NOT EXISTS idx_actions_conversation ON manager_actions(conversation_id);

-- ---------------------------------------------------------------------------
-- Reports — every generated report, kept forever.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY,
  -- 'daily' | 'weekly' | 'briefing' | 'custom'
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  -- The numbers the summary was written from, so an old report can be
  -- re-read or re-rendered without recomputing against changed data.
  metrics TEXT NOT NULL DEFAULT '{}',
  summary TEXT NOT NULL,
  -- 'manager' | 'schedule' | 'owner'
  generated_by TEXT NOT NULL DEFAULT 'manager',
  scheduled_task_id TEXT,
  generated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reports_type ON reports(type, generated_at);
CREATE INDEX IF NOT EXISTS idx_reports_generated ON reports(generated_at);

-- ---------------------------------------------------------------------------
-- Scheduled tasks — "every morning at 9" as a stored row, not a promise.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS scheduled_tasks (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  -- 'daily_report' | 'weekly_report'
  kind TEXT NOT NULL,
  -- The owner's sentence that created it, kept verbatim.
  instruction TEXT NOT NULL DEFAULT '',
  -- Local wall-clock the owner asked for, plus the IANA zone it's relative to.
  -- Stored as parts rather than a cron string so it can be displayed back in
  -- the owner's own terms and re-evaluated if the zone changes.
  hour INTEGER NOT NULL DEFAULT 9,
  minute INTEGER NOT NULL DEFAULT 0,
  -- 0=Sunday..6=Saturday for weekly; NULL for daily.
  day_of_week INTEGER,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  active INTEGER NOT NULL DEFAULT 1,
  last_run_at TEXT,
  last_run_status TEXT,
  next_run_at TEXT,
  conversation_id TEXT REFERENCES manager_conversations(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_scheduled_active ON scheduled_tasks(active, next_run_at);

-- ===========================================================================
-- Communications Centre. A tool the Manager uses, not another agent.
--
-- Deliberately TEXT/INTEGER only, like the manager tables above, so one body
-- is valid in both SQLite and Postgres and the two can never drift.
--
-- Nothing in here may reach `sent` without `approved_at` being set first. That
-- is enforced in code (packages/core/src/comms/commsService.ts) rather than by
-- a constraint, because the useful failure is a clear refusal with a reason,
-- not a constraint violation the owner has to interpret.
-- ===========================================================================
CREATE TABLE IF NOT EXISTS communications (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL,
  direction TEXT NOT NULL DEFAULT 'outbound',
  status TEXT NOT NULL,

  contact_name TEXT,
  business_name TEXT,
  destination TEXT NOT NULL,
  sender TEXT,

  subject TEXT,
  body TEXT NOT NULL,

  approved_at TEXT,
  approved_by TEXT,
  scheduled_for TEXT,
  sent_at TEXT,
  provider_message_id TEXT,
  provider TEXT,
  error TEXT,

  conversation_id TEXT,
  action_id TEXT,
  lead_id TEXT,
  pipedrive_person_id INTEGER,
  pipedrive_org_id INTEGER,
  pipedrive_deal_id INTEGER,
  pipedrive_activity_id INTEGER,
  in_reply_to_id TEXT,

  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_comms_status ON communications(status, created_at);
CREATE INDEX IF NOT EXISTS idx_comms_channel ON communications(channel, created_at);
CREATE INDEX IF NOT EXISTS idx_comms_destination ON communications(destination);
CREATE INDEX IF NOT EXISTS idx_comms_lead ON communications(lead_id);
CREATE INDEX IF NOT EXISTS idx_comms_conversation ON communications(conversation_id);
-- Delivery and reply webhooks arrive knowing only the provider's own id.
CREATE INDEX IF NOT EXISTS idx_comms_provider_message ON communications(provider_message_id);

-- What the operation costs to run: subscriptions and metered usage.
-- amount_minor is minor units (cents) as an INTEGER, never a float — a spend
-- total that disagrees with the bank statement by a penny is worthless.
CREATE TABLE IF NOT EXISTS costs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  vendor TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  amount_minor INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'USD',
  interval TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  units INTEGER,
  unit_label TEXT,
  automatic INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS costs_started_at_idx ON costs (started_at DESC);

-- Operator-set values that belong to the business rather than the deployment.
-- A spending cap is changed from the dashboard, not by a redeploy.
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- ---------------------------------------------------------------------------
-- Booking-platform town directories
--
-- What these platforms publish is a directory per town and trade, not a
-- per-business search. Reading one town once answers the booking question for
-- every lead in it, which is why this is a table rather than a per-lead
-- lookup.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS directory_listings (
  id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  city TEXT NOT NULL,
  state TEXT NOT NULL,
  industry TEXT NOT NULL,
  business_name TEXT NOT NULL,
  profile_url TEXT NOT NULL,
  crawled_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_directory_listings_scope
  ON directory_listings(platform, state, city, industry);
CREATE UNIQUE INDEX IF NOT EXISTS idx_directory_listings_profile
  ON directory_listings(platform, profile_url, industry);

-- Whether a town-and-trade was actually read, and how it went.
--
-- This is what makes a "no online booking" safe to record. Without it the
-- matcher cannot tell "we read this town and they are not in it" from "we
-- never read this town", and those two must never produce the same answer.
CREATE TABLE IF NOT EXISTS directory_crawls (
  id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  city TEXT NOT NULL,
  state TEXT NOT NULL,
  industry TEXT NOT NULL,
  status TEXT NOT NULL,
  listings_found INTEGER NOT NULL DEFAULT 0,
  pages_read INTEGER NOT NULL DEFAULT 0,
  detail TEXT,
  crawled_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_directory_crawls_scope
  ON directory_crawls(state, city, industry);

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
  updated_at TEXT NOT NULL,
  submission_id TEXT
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
  processed_at TEXT,
  submission_id TEXT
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
  reviewed_by TEXT,
  relation TEXT NOT NULL DEFAULT 'new',
  related_technique_id TEXT,
  relation_note TEXT,
  submission_id TEXT,
  revision INTEGER NOT NULL DEFAULT 1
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

-- "Teach your AI": one row per message sent from the teach box, with live
-- counters of what was found, learned, skipped and failed.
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

-- Every earlier wording of a lesson (technique). Written before each change,
-- so an edit or an AI revision can always be traced and compared.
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

-- Email campaigns: first contact to many leads, in versions that are compared.
-- Audience, versions, settings and the latest report are JSON: they are read
-- and written whole, never queried by field.
CREATE TABLE IF NOT EXISTS sales_campaigns (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL,
  audience TEXT NOT NULL DEFAULT '{}',
  variants TEXT NOT NULL DEFAULT '[]',
  settings TEXT NOT NULL DEFAULT '{}',
  round INTEGER NOT NULL DEFAULT 1,
  previous_campaign_id TEXT,
  created_by TEXT NOT NULL,
  note TEXT,
  report TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_sales_campaigns_status ON sales_campaigns(status, created_at);

-- One row per campaign email (a draft in sales_drafts): which campaign, which
-- version, which lead, and where it is between approval and sending.
CREATE TABLE IF NOT EXISTS sales_campaign_messages (
  draft_id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL,
  variant_key TEXT NOT NULL,
  lead_id TEXT NOT NULL,
  step TEXT NOT NULL,
  follow_up_of TEXT,
  approved_at TEXT,
  approved_by TEXT,
  approved_hash TEXT,
  sent_at TEXT,
  error TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_campaign_messages_campaign ON sales_campaign_messages(campaign_id);
CREATE INDEX IF NOT EXISTS idx_campaign_messages_lead ON sales_campaign_messages(lead_id);
CREATE INDEX IF NOT EXISTS idx_campaign_messages_queue ON sales_campaign_messages(sent_at, approved_at);
