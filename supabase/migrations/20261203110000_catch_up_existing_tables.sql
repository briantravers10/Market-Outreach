-- Catch-up: tables the app already uses (schema.sql) that were never written
-- down as Supabase migrations. Idempotent, so applying it to a database that
-- already has them changes nothing.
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

ALTER TABLE public.communications     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.costs              ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.app_settings       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.directory_listings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.directory_crawls   ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon, authenticated;
