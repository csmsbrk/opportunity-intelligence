import {
  DEFAULT_TARGET_COUNTRIES,
  formatRegionName,
  normalizeCountryList
} from "../../shared/regions";
import type {
  Evidence,
  Opportunity,
  Organiser,
  PhilippinesEligibility,
  RemoteStatus,
  VerificationStatus
} from "../../shared/types";

export interface RegionMetaInput {
  region_scope: "global" | "allowlist" | "restricted" | "unknown";
  eligible_countries: string[];
  excluded_countries: string[];
}

export interface VerificationOptions {
  targetCountries?: string[];
  regionMeta?: RegionMetaInput | null;
}

export interface VerificationResult {
  recommendedStatus: VerificationStatus;
  hardGatePassed: boolean;
  exclusionReasons: string[];
  missingRequirements: string[];
  philippinesEligibility: PhilippinesEligibility;
  remoteStatus: RemoteStatus;
  targetCountries: string[];
  eligibleForCountries: string[];
  excludedForCountries: string[];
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

const COUNTRY_ONLY_PATTERNS: Array<{ pattern: RegExp; allowed: string[] }> = [
  {
    pattern: /\b(?:us|u\.s\.|united states) residents only\b|\bopen only to (?:legal )?residents of the (?:united states|us)\b/i,
    allowed: ["US"]
  },
  {
    pattern: /\b(?:uk|united kingdom) (?:residents )?only\b|\bopen only to (?:legal )?residents of the (?:united kingdom|uk)\b/i,
    allowed: ["GB"]
  },
  {
    pattern: /\bcanada (?:residents )?only\b|\bopen only to (?:legal )?residents of canada\b/i,
    allowed: ["CA"]
  },
  {
    pattern: /\b(?:eu|european union) (?:residents )?only\b|\bopen only to (?:legal )?residents of the (?:european union|eu)\b/i,
    allowed: ["EU", "DE", "FR", "NL"]
  },
  {
    pattern: /\baustralia (?:residents )?only\b/i,
    allowed: ["AU"]
  },
  {
    pattern: /\bindia (?:residents )?only\b/i,
    allowed: ["IN"]
  },
  {
    pattern: /\bsingapore (?:residents )?only\b/i,
    allowed: ["SG"]
  }
];

const GLOBAL_POSITIVE_PATTERNS = [
  /\bopen worldwide\b/i,
  /\bglobal(?:ly)? eligible\b/i,
  /\binternational participants welcome\b/i,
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

function evaluateTargetCountries(
  targetCountries: string[],
  combinedText: string,
  phEligibility: PhilippinesEligibility,
  regionMeta?: RegionMetaInput | null
): { eligible: string[]; excluded: string[]; unknown: string[] } {
  const eligible: string[] = [];
  const excluded: string[] = [];
  const unknown: string[] = [];

  // Check if text explicitly restricts to a specific country
  let textOnlyAllowed: string[] | null = null;
  for (const rule of COUNTRY_ONLY_PATTERNS) {
    if (rule.pattern.test(combinedText)) {
      textOnlyAllowed = rule.allowed;
      break;
    }
  }

  const phExplicitlyExcluded =
    phEligibility === "excluded" ||
    /\bphilippines (?:is |are )?(?:excluded|not eligible|ineligible)\b/i.test(combinedText);

  const isGloballyOpen =
    regionMeta?.region_scope === "global" ||
    GLOBAL_POSITIVE_PATTERNS.some((p) => p.test(combinedText));

  for (const code of targetCountries) {
    if (code === "GLOBAL") {
      if (textOnlyAllowed) {
        excluded.push(code);
      } else if (isGloballyOpen || phEligibility === "confirmed") {
        eligible.push(code);
      } else {
        unknown.push(code);
      }
      continue;
    }

    if (regionMeta?.excluded_countries.includes(code)) {
      excluded.push(code);
      continue;
    }

    if (code === "PH" && phExplicitlyExcluded) {
      excluded.push(code);
      continue;
    }

    if (textOnlyAllowed) {
      if (textOnlyAllowed.includes(code)) {
        eligible.push(code);
      } else {
        excluded.push(code);
      }
      continue;
    }

    if (regionMeta?.region_scope === "allowlist" && regionMeta.eligible_countries.length > 0) {
      if (
        regionMeta.eligible_countries.includes(code) ||
        regionMeta.eligible_countries.includes("GLOBAL")
      ) {
        eligible.push(code);
      } else {
        excluded.push(code);
      }
      continue;
    }

    if (regionMeta?.eligible_countries.includes(code)) {
      eligible.push(code);
      continue;
    }

    if (code === "PH" && phEligibility === "confirmed") {
      eligible.push(code);
      continue;
    }

    if (isGloballyOpen) {
      eligible.push(code);
      continue;
    }

    // Legacy confirmed global Devpost records that confirmed PH without excluding other non-OFAC countries
    if (phEligibility === "confirmed" && (!regionMeta || regionMeta.region_scope === "unknown")) {
      eligible.push(code);
      continue;
    }

    unknown.push(code);
  }

  return { eligible, excluded, unknown };
}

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
  nowMs: number = Date.now(),
  options?: VerificationOptions
): VerificationResult {
  const targetCountries = normalizeCountryList(
    options?.targetCountries ?? DEFAULT_TARGET_COUNTRIES
  );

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
        remoteStatus,
        targetCountries,
        eligibleForCountries: [],
        excludedForCountries: targetCountries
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
  if (opportunity.entry_cost_amount !== null && opportunity.entry_cost_amount > 0) {
    exclusionReasons.push(`Entry cost (${opportunity.entry_cost_amount}) exceeds 0 budget`);
  }

  // 4. Hard gate: in-person / physical attendance
  if (remoteStatus === "in_person") {
    exclusionReasons.push("Requires physical attendance or travel");
  } else if (IN_PERSON_PATTERNS.some((pattern) => pattern.test(combinedText))) {
    remoteStatus = "in_person";
    exclusionReasons.push("Rules/description indicate mandatory in-person attendance");
  }

  // 5. Hard gate: target country eligibility
  const geo = evaluateTargetCountries(
    targetCountries,
    combinedText,
    philippinesEligibility,
    options?.regionMeta
  );

  if (geo.excluded.includes("PH")) {
    philippinesEligibility = "excluded";
  }

  if (geo.excluded.length === targetCountries.length) {
    const names = targetCountries.map(formatRegionName).join(", ");
    exclusionReasons.push(`Participants from selected region(s) (${names}) are excluded`);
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
      remoteStatus,
      targetCountries,
      eligibleForCountries: geo.eligible,
      excludedForCountries: geo.excluded
    };
  }

  // Infer soft signals without ever promoting to 'confirmed' automatically
  if (
    philippinesEligibility === "unknown" &&
    (GLOBAL_POSITIVE_PATTERNS.some((pattern) => pattern.test(combinedText)) ||
      /\bphilippines\b/i.test(combinedText))
  ) {
    philippinesEligibility = "conditional";
  }

  if (
    remoteStatus === "unknown" &&
    REMOTE_POSITIVE_PATTERNS.some((pattern) => pattern.test(combinedText))
  ) {
    remoteStatus = "fully_remote";
  }

  const targetNames = targetCountries.map(formatRegionName).join(", ");
  const hasConfirmedRegion = geo.eligible.length > 0;

  if (!hasConfirmedRegion) {
    missingRequirements.push(`Official rules confirming eligibility for ${targetNames}`);
  }
  if (opportunity.entry_cost_amount === null) {
    missingRequirements.push("Verification that entry is free (₱0)");
  }
  if (opportunity.additional_wagering_required === null) {
    missingRequirements.push("Verification that no wagering or deposit is required");
  }
  if (remoteStatus !== "fully_remote" && remoteStatus !== "hybrid_remote_eligible") {
    missingRequirements.push("Verification that participation is fully remote");
  }
  if (opportunity.all_stages_remote_verified !== 1) {
    missingRequirements.push("Verification that all stages (including finals) are remote");
  }
  if (opportunity.remote_payout_verified !== 1) {
    missingRequirements.push(`Verification of remote prize payout or delivery to ${targetNames}`);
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
      remoteStatus,
      targetCountries,
      eligibleForCountries: geo.eligible,
      excludedForCountries: geo.excluded
    };
  }

  const hasSomeEvidence =
    hasConfirmedRegion ||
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
    remoteStatus,
    targetCountries,
    eligibleForCountries: geo.eligible,
    excludedForCountries: geo.excluded
  };
}
