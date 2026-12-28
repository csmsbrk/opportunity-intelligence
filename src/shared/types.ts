export const VERIFICATION_STATUSES = [
  "confirmed",
  "conditional",
  "unverified",
  "excluded",
  "expired"
] as const;
export type VerificationStatus = (typeof VERIFICATION_STATUSES)[number];

export const LEGITIMACY_STATUSES = [
  "confirmed",
  "conditional",
  "unverified",
  "excluded"
] as const;
export type LegitimacyStatus = (typeof LEGITIMACY_STATUSES)[number];

export const REWARD_TYPES = [
  "cash",
  "crypto",
  "product",
  "credit",
  "other",
  "unknown"
] as const;
export type RewardType = (typeof REWARD_TYPES)[number];

export const PHILIPPINES_ELIGIBILITY_VALUES = [
  "confirmed",
  "conditional",
  "unverified",
  "excluded",
  "unknown"
] as const;
export type PhilippinesEligibility = (typeof PHILIPPINES_ELIGIBILITY_VALUES)[number];

export const REMOTE_STATUS_VALUES = [
  "fully_remote",
  "hybrid_remote_eligible",
  "in_person",
  "unknown"
] as const;
export type RemoteStatus = (typeof REMOTE_STATUS_VALUES)[number];

export const EVIDENCE_CONFIDENCE_VALUES = [
  "high",
  "medium",
  "low",
  "unverified"
] as const;
export type EvidenceConfidence = (typeof EVIDENCE_CONFIDENCE_VALUES)[number];

export const OPPORTUNITY_CATEGORIES = [
  "giveaway",
  "ai_software_competition",
  "hackathon",
  "coding_challenge",
  "open_source",
  "ai_agent_competition",
  "cloud_aws_competition",
  "online_cash_competition",
  "skill_tournament",
  "creator_competition",
  "online_promotion",
  "other"
] as const;
export type OpportunityCategory = (typeof OPPORTUNITY_CATEGORIES)[number];

export interface Organiser {
  id: string;
  name: string;
  website_url: string | null;
  legitimacy_status: LegitimacyStatus;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

export interface Opportunity {
  id: string;
  title: string;
  organiser_id: string | null;
  category: string;
  official_url: string;
  registration_url: string | null;
  rules_url: string | null;
  description: string | null;
  prize_pool_amount: number | null;
  prize_currency: string | null;
  first_prize_amount: number | null;
  reward_type: RewardType;
  entry_cost_amount: number | null;
  entry_cost_currency: string;
  additional_wagering_required: number | null;
  philippines_eligibility: PhilippinesEligibility;
  remote_status: RemoteStatus;
  all_stages_remote_verified: number;
  remote_payout_verified: number;
  payment_method: string | null;
  withdrawal_conditions: string | null;
  registration_deadline: string | null;
  event_start: string | null;
  event_end: string | null;
  verification_status: VerificationStatus;
  exclusion_reason: string | null;
  skill_alignment: string | null;
  estimated_hours: number | null;
  last_verified_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface Evidence {
  id: string;
  opportunity_id: string;
  source_url: string;
  source_type: string;
  claim: string;
  evidence_text: string | null;
  checked_at: string;
  confidence: EvidenceConfidence;
}

export interface DiscoverySource {
  id: string;
  name: string;
  source_url: string;
  source_type: string;
  enabled: number;
  last_checked_at: string | null;
  last_status: string | null;
  created_at: string;
}

export interface OpportunityHistory {
  id: string;
  opportunity_id: string;
  previous_status: string | null;
  new_status: string;
  change_reason: string | null;
  changed_at: string;
}

export interface GlobalHistoryItem extends OpportunityHistory {
  opportunity_title: string;
}

export interface ScoreBreakdown {
  total: number;
  eligible: boolean;
  verificationScore: number;
  prizeScore: number;
  skillScore: number;
  practicalityScore: number;
  organiserScore: number;
  matchedSkills: string[];
  missingRequirements: string[];
  exclusionReasons: string[];
  eligibleForCountries: string[];
  excludedForCountries: string[];
  estimatedWinProbability: number | null;
  explanation: string;
}

export interface UserPreferences {
  targetCountries: string[];
  currency: string;
  maxEntryBudget: number;
}

export interface EnrichedOpportunity extends Opportunity {
  organiser_name: string | null;
  organiser_legitimacy?: LegitimacyStatus | null;
  evidence_count: number;
  score: ScoreBreakdown;
}

export interface StatsSummary {
  total_opportunities: number;
  confirmed: number;
  conditional: number;
  unverified: number;
  excluded: number;
  expired: number;
  free_to_enter: number;
  philippines_eligible: number;
  closing_soon: number;
  active_sources: number;
  total_organisers: number;
  total_evidence: number;
}

export interface HealthStatus {
  status: "ok" | "degraded";
  service: string;
  databaseConfigured: boolean;
  databaseReachable: boolean;
  schemaReady: boolean;
  missingTables?: string[];
  counts?: Record<string, number>;
  error?: string;
}

export interface SourceRunSummary {
  sourceId: string;
  sourceName: string;
  sourceType: string;
  status: "ok" | "error";
  fetched: number;
  created: number;
  updated: number;
  excluded: number;
  error?: string;
}

export interface DiscoveryRunSummary {
  startedAt: string;
  completedAt: string;
  sourcesChecked: number;
  totalFetched: number;
  totalCreated: number;
  totalUpdated: number;
  totalExcluded: number;
  expiredFlagged: number;
  sources: SourceRunSummary[];
}
