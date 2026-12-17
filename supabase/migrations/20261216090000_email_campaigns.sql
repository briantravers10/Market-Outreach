-- Email campaigns.
--
-- Additive only: two new tables. No existing row, column or table is changed
-- or removed.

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

ALTER TABLE sales_campaigns ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_campaign_messages ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON sales_campaigns FROM anon, authenticated;
REVOKE ALL ON sales_campaign_messages FROM anon, authenticated;
