PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS organisers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  website_url TEXT,
  legitimacy_status TEXT NOT NULL DEFAULT 'unverified'
    CHECK (legitimacy_status IN ('confirmed', 'conditional', 'unverified', 'excluded')),
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS opportunities (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  organiser_id TEXT REFERENCES organisers(id),
  category TEXT NOT NULL,
  official_url TEXT NOT NULL,
  registration_url TEXT,
  rules_url TEXT,
  description TEXT,
  prize_pool_amount REAL,
  prize_currency TEXT,
  first_prize_amount REAL,
  reward_type TEXT NOT NULL DEFAULT 'unknown'
    CHECK (reward_type IN ('cash', 'crypto', 'product', 'credit', 'other', 'unknown')),
  entry_cost_amount REAL NOT NULL DEFAULT 0,
  entry_cost_currency TEXT NOT NULL DEFAULT 'PHP',
  additional_wagering_required INTEGER NOT NULL DEFAULT 0 CHECK (additional_wagering_required IN (0, 1)),
  philippines_eligibility TEXT NOT NULL DEFAULT 'unknown'
    CHECK (philippines_eligibility IN ('confirmed', 'conditional', 'unverified', 'excluded', 'unknown')),
  remote_status TEXT NOT NULL DEFAULT 'unknown'
    CHECK (remote_status IN ('fully_remote', 'hybrid_remote_eligible', 'in_person', 'unknown')),
  all_stages_remote_verified INTEGER NOT NULL DEFAULT 0 CHECK (all_stages_remote_verified IN (0, 1)),
  remote_payout_verified INTEGER NOT NULL DEFAULT 0 CHECK (remote_payout_verified IN (0, 1)),
  payment_method TEXT,
  withdrawal_conditions TEXT,
  registration_deadline TEXT,
  event_start TEXT,
  event_end TEXT,
  verification_status TEXT NOT NULL DEFAULT 'unverified'
    CHECK (verification_status IN ('confirmed', 'conditional', 'unverified', 'excluded', 'expired')),
  exclusion_reason TEXT,
  skill_alignment TEXT,
  estimated_hours REAL,
  last_verified_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS evidence (
  id TEXT PRIMARY KEY,
  opportunity_id TEXT NOT NULL REFERENCES opportunities(id) ON DELETE CASCADE,
  source_url TEXT NOT NULL,
  source_type TEXT NOT NULL,
  claim TEXT NOT NULL,
  evidence_text TEXT,
  checked_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  confidence TEXT NOT NULL DEFAULT 'unverified'
    CHECK (confidence IN ('high', 'medium', 'low', 'unverified'))
);

CREATE TABLE IF NOT EXISTS discovery_sources (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  source_url TEXT NOT NULL UNIQUE,
  source_type TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  last_checked_at TEXT,
  last_status TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS opportunity_history (
  id TEXT PRIMARY KEY,
  opportunity_id TEXT NOT NULL REFERENCES opportunities(id) ON DELETE CASCADE,
  previous_status TEXT,
  new_status TEXT NOT NULL,
  change_reason TEXT,
  changed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_opportunities_status_deadline
  ON opportunities(verification_status, registration_deadline);

CREATE INDEX IF NOT EXISTS idx_opportunities_category
  ON opportunities(category);

CREATE INDEX IF NOT EXISTS idx_evidence_opportunity
  ON evidence(opportunity_id);

CREATE INDEX IF NOT EXISTS idx_history_opportunity
  ON opportunity_history(opportunity_id, changed_at);
