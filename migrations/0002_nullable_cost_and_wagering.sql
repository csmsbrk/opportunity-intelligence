-- P0-4: Make entry_cost_amount and additional_wagering_required nullable so unknown
-- values are never conflated with verified free (0) or verified no-wagering (0).
-- Existing rows only retain verified 0 values when supporting evidence explicitly
-- justifies free entry or no wagering/purchase; otherwise they become NULL.
-- Any previously confirmed opportunity whose cost or wagering becomes NULL is
-- downgraded to 'conditional' and logged in opportunity_history.

PRAGMA foreign_keys = OFF;

CREATE TABLE opportunities_new (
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
  entry_cost_amount REAL
    CHECK (entry_cost_amount IS NULL OR entry_cost_amount >= 0),
  entry_cost_currency TEXT NOT NULL DEFAULT 'PHP',
  additional_wagering_required INTEGER
    CHECK (additional_wagering_required IS NULL OR additional_wagering_required IN (0, 1)),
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

INSERT INTO opportunities_new (
  id, title, organiser_id, category, official_url, registration_url, rules_url,
  description, prize_pool_amount, prize_currency, first_prize_amount, reward_type,
  entry_cost_amount, entry_cost_currency, additional_wagering_required,
  philippines_eligibility, remote_status, all_stages_remote_verified,
  remote_payout_verified, payment_method, withdrawal_conditions,
  registration_deadline, event_start, event_end, verification_status,
  exclusion_reason, skill_alignment, estimated_hours, last_verified_at,
  created_at, updated_at
)
SELECT
  o.id, o.title, o.organiser_id, o.category, o.official_url, o.registration_url, o.rules_url,
  o.description, o.prize_pool_amount, o.prize_currency, o.first_prize_amount, o.reward_type,
  CASE
    WHEN o.entry_cost_amount > 0 THEN o.entry_cost_amount
    WHEN o.entry_cost_amount = 0 AND EXISTS (
      SELECT 1 FROM evidence e
      WHERE e.opportunity_id = o.id
        AND (
          LOWER(COALESCE(e.claim, '') || ' ' || COALESCE(e.evidence_text, '')) LIKE '%no purchase%'
          OR LOWER(COALESCE(e.claim, '') || ' ' || COALESCE(e.evidence_text, '')) LIKE '%free entry%'
          OR LOWER(COALESCE(e.claim, '') || ' ' || COALESCE(e.evidence_text, '')) LIKE '%free to enter%'
          OR LOWER(COALESCE(e.claim, '') || ' ' || COALESCE(e.evidence_text, '')) LIKE '%no entry fee%'
          OR LOWER(COALESCE(e.claim, '') || ' ' || COALESCE(e.evidence_text, '')) LIKE '%totally free%'
        )
    ) THEN 0
    ELSE NULL
  END AS entry_cost_amount,
  o.entry_cost_currency,
  CASE
    WHEN o.additional_wagering_required = 1 THEN 1
    WHEN o.additional_wagering_required = 0 AND EXISTS (
      SELECT 1 FROM evidence e
      WHERE e.opportunity_id = o.id
        AND (
          LOWER(COALESCE(e.claim, '') || ' ' || COALESCE(e.evidence_text, '')) LIKE '%no purchase%'
          OR LOWER(COALESCE(e.claim, '') || ' ' || COALESCE(e.evidence_text, '')) LIKE '%no wagering%'
          OR LOWER(COALESCE(e.claim, '') || ' ' || COALESCE(e.evidence_text, '')) LIKE '%no deposit%'
          OR LOWER(COALESCE(e.claim, '') || ' ' || COALESCE(e.evidence_text, '')) LIKE '%no payment necessary%'
          OR LOWER(COALESCE(e.claim, '') || ' ' || COALESCE(e.evidence_text, '')) LIKE '%free entry%'
        )
    ) THEN 0
    ELSE NULL
  END AS additional_wagering_required,
  o.philippines_eligibility, o.remote_status, o.all_stages_remote_verified,
  o.remote_payout_verified, o.payment_method, o.withdrawal_conditions,
  o.registration_deadline, o.event_start, o.event_end, o.verification_status,
  o.exclusion_reason, o.skill_alignment, o.estimated_hours, o.last_verified_at,
  o.created_at, o.updated_at
FROM opportunities o;

DROP TABLE opportunities;
ALTER TABLE opportunities_new RENAME TO opportunities;

CREATE INDEX IF NOT EXISTS idx_opportunities_status_deadline
  ON opportunities(verification_status, registration_deadline);

CREATE INDEX IF NOT EXISTS idx_opportunities_category
  ON opportunities(category);

-- Log history and downgrade any confirmed rows that lack evidence for free entry or no wagering
INSERT INTO opportunity_history (id, opportunity_id, previous_status, new_status, change_reason)
SELECT
  'mig0002-' || id,
  id,
  'confirmed',
  'conditional',
  'Migration 0002: entry_cost_amount or additional_wagering_required not evidenced; set to unknown'
FROM opportunities
WHERE verification_status = 'confirmed'
  AND (entry_cost_amount IS NULL OR additional_wagering_required IS NULL);

UPDATE opportunities
SET verification_status = 'conditional',
    updated_at = CURRENT_TIMESTAMP
WHERE verification_status = 'confirmed'
  AND (entry_cost_amount IS NULL OR additional_wagering_required IS NULL);

PRAGMA foreign_keys = ON;
