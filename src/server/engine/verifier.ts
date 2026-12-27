import type {
  Evidence,
  Opportunity,
  Organiser,
  PhilippinesEligibility,
  RemoteStatus,
  VerificationStatus
} from "../../shared/types";

export interface VerificationResult {
  recommendedStatus: VerificationStatus;
  hardGatePassed: boolean;
  exclusionReasons: string[];
  missingRequirements: string[];
  philippinesEligibility: PhilippinesEligibility;
  remoteStatus: RemoteStatus;
}

const WAGERING_PATTERNS = [
  /\bwager(?:ing)?\b/i,
  /\bminimum deposit\b/i,
  /\bdeposit required\b/i,
  /\breal[- ]money bet\b/i,
  /\bpaid subscription required\b/i,
  /\bbuy[- ]in\b/i,
  /\bentry fee\b/i
];

const IN_PERSON_PATTERNS = [
  /\bin[- ]person only\b/i,
  /\bmandatory physical attendance\b/i,
  /\bmust attend in person\b/i,
  /\bon[- ]site attendance required\b/i,
  /\bphysical prize pickup only\b/i
];

const PH_EXCLUDED_PATTERNS = [
  /\bphilippines (?:is |are )?(?:excluded|not eligible|ineligible)\b/i,
  /\b(?:us|u\.s\.|united states) residents only\b/i,
  /\bopen only to (?:legal )?residents of the (?:united states|us|uk|united kingdom|canada|european union)\b/i,
  /\b(?:uk|canada|eu|australia) only\b/i
];

const PH_POSITIVE_PATTERNS = [
  /\bopen worldwide\b/i,
  /\bglobal(?:ly)? eligible\b/i,
  /\binternational participants welcome\b/i,
  /\bphilippines\b/i,
  /\bopen to (?:all )?countries\b/i
];

const REMOTE_POSITIVE_PATTERNS = [
  /\bfully remote\b/i,
  /\b100% online\b/i,
  /\bfully online\b/i,
  /\bonline only\b/i,
  /\bvirtual hackathon\b/i,
  /\bremote participation\b/i
];

export function evaluateOpportunityVerification(
  opportunity: Pick<
    Opportunity,
    | "title"
    | "description"
    | "rules_url"
    | "entry_cost_amount"
    | "additional_wagering_required"
    | "philippines_eligibility"
    | "remote_status"
    | "all_stages_remote_verified"
    | "remote_payout_verified"
    | "registration_deadline"
    | "withdrawal_conditions"
    | "payment_method"
  >,
  organiser?: Pick<Organiser, "legitimacy_status"> | null,
  evidence: Array<Pick<Evidence, "claim" | "evidence_text" | "confidence">> = [],
  nowMs: number = Date.now()
): VerificationResult {
  const combinedText = [
    opportunity.title,
    opportunity.description ?? "",
    opportunity.withdrawal_conditions ?? "",
    ...evidence.map((e) => `${e.claim} ${e.evidence_text ?? ""}`)
  ].join("\n");

  const exclusionReasons: string[] = [];
  const missingRequirements: string[] = [];

  let philippinesEligibility: PhilippinesEligibility = opportunity.philippines_eligibility;
  let remoteStatus: RemoteStatus = opportunity.remote_status;

  // 1. Deadline expiry check
  if (opportunity.registration_deadline) {
    const deadlineMs = Date.parse(opportunity.registration_deadline);
    if (!Number.isNaN(deadlineMs) && deadlineMs < nowMs) {
      return {
        recommendedStatus: "expired",
        hardGatePassed: false,
        exclusionReasons: ["Registration deadline has passed"],
        missingRequirements: [],
        philippinesEligibility,
        remoteStatus
      };
    }
  }

  // 2. Hard gate: wagering / deposits / mandatory purchase
  if (opportunity.additional_wagering_required === 1) {
    exclusionReasons.push("Requires wagering, deposit, or mandatory financial commitment");
  } else if (WAGERING_PATTERNS.some((pattern) => pattern.test(combinedText))) {
    exclusionReasons.push("Rules/description mention wagering, deposit, buy-in, or entry fee");
  }

  // 3. Hard gate: entry cost > 0 (₱0 budget)
  if (opportunity.entry_cost_amount > 0) {
    exclusionReasons.push(`Entry cost (${opportunity.entry_cost_amount}) exceeds ₱0 budget`);
  }

  // 4. Hard gate: in-person / physical attendance
  if (remoteStatus === "in_person") {
    exclusionReasons.push("Requires physical attendance or travel");
  } else if (IN_PERSON_PATTERNS.some((pattern) => pattern.test(combinedText))) {
    remoteStatus = "in_person";
    exclusionReasons.push("Rules/description indicate mandatory in-person attendance");
  }

  // 5. Hard gate: Philippines eligibility
  if (philippinesEligibility === "excluded") {
    exclusionReasons.push("Participants from the Philippines are excluded");
  } else if (PH_EXCLUDED_PATTERNS.some((pattern) => pattern.test(combinedText))) {
    philippinesEligibility = "excluded";
    exclusionReasons.push("Geographic restrictions exclude the Philippines");
  }

  // 6. Hard gate: Organiser excluded
  if (organiser?.legitimacy_status === "excluded") {
    exclusionReasons.push("Organiser is marked as excluded");
  }

  if (exclusionReasons.length > 0) {
    return {
      recommendedStatus: "excluded",
      hardGatePassed: false,
      exclusionReasons,
      missingRequirements: [],
      philippinesEligibility,
      remoteStatus
    };
  }

  // Infer soft signals without ever promoting to 'confirmed' automatically
  if (
    philippinesEligibility === "unknown" &&
    PH_POSITIVE_PATTERNS.some((pattern) => pattern.test(combinedText))
  ) {
    philippinesEligibility = "conditional";
  }

  if (
    remoteStatus === "unknown" &&
    REMOTE_POSITIVE_PATTERNS.some((pattern) => pattern.test(combinedText))
  ) {
    remoteStatus = "fully_remote";
  }

  // Check confirmation requirements
  if (philippinesEligibility !== "confirmed") {
    missingRequirements.push("Official rules confirming Philippines eligibility");
  }
  if (remoteStatus !== "fully_remote" && remoteStatus !== "hybrid_remote_eligible") {
    missingRequirements.push("Verification that participation is fully remote");
  }
  if (opportunity.all_stages_remote_verified !== 1) {
    missingRequirements.push("Verification that all stages (including finals) are remote");
  }
  if (opportunity.remote_payout_verified !== 1) {
    missingRequirements.push("Verification of remote prize payout or delivery to the Philippines");
  }
  if (!opportunity.rules_url && evidence.length === 0) {
    missingRequirements.push("Official rules URL or supporting evidence record");
  }

  if (missingRequirements.length === 0) {
    return {
      recommendedStatus: "confirmed",
      hardGatePassed: true,
      exclusionReasons: [],
      missingRequirements: [],
      philippinesEligibility,
      remoteStatus
    };
  }

  const hasSomeEvidence =
    philippinesEligibility === "confirmed" ||
    philippinesEligibility === "conditional" ||
    remoteStatus === "fully_remote" ||
    remoteStatus === "hybrid_remote_eligible" ||
    Boolean(opportunity.rules_url) ||
    evidence.length > 0;

  return {
    recommendedStatus: hasSomeEvidence ? "conditional" : "unverified",
    hardGatePassed: true,
    exclusionReasons: [],
    missingRequirements,
    philippinesEligibility,
    remoteStatus
  };
}
