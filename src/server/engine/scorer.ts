import type { Evidence, Opportunity, Organiser } from "../../shared/types";
import {
  evaluateOpportunityVerification,
  type VerificationOptions,
  type VerificationResult
} from "./verifier";

export type EvidenceSummary = Pick<Evidence, "claim" | "evidence_text" | "confidence">;

const EVIDENCE_BATCH_SIZE = 50;

export async function loadEvidenceMapByOpportunityIds(
  db: D1Database,
  opportunityIds: string[]
): Promise<Map<string, EvidenceSummary[]>> {
  const map = new Map<string, EvidenceSummary[]>();
  const uniqueIds = Array.from(new Set(opportunityIds.filter(Boolean)));
  if (uniqueIds.length === 0) {
    return map;
  }

  for (let i = 0; i < uniqueIds.length; i += EVIDENCE_BATCH_SIZE) {
    const chunk = uniqueIds.slice(i, i + EVIDENCE_BATCH_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = await db
      .prepare(
        `SELECT opportunity_id, claim, evidence_text, confidence
         FROM evidence
         WHERE opportunity_id IN (${placeholders})
         ORDER BY checked_at DESC`
      )
      .bind(...chunk)
      .all<EvidenceSummary & { opportunity_id: string }>();

    for (const row of rows.results ?? []) {
      const list = map.get(row.opportunity_id) ?? [];
      list.push({
        claim: row.claim,
        evidence_text: row.evidence_text,
        confidence: row.confidence
      });
      map.set(row.opportunity_id, list);
    }
  }

  return map;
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

const SKILL_KEYWORDS: Array<{ label: string; patterns: RegExp[] }> = [
  { label: "AI & Agents", patterns: [/\bagentic\b/i, /\bai agent/i, /\bllm\b/i, /\bgenerative ai\b/i, /\bartificial intelligence\b/i, /\bmachine learning\b/i] },
  { label: "Software Engineering", patterns: [/\bsoftware\b/i, /\bdeveloper\b/i, /\bprogramming\b/i, /\bcoding\b/i, /\bweb app\b/i, /\bfull[- ]stack\b/i] },
  { label: "Backend & APIs", patterns: [/\bbackend\b/i, /\bapi\b/i, /\bwebhook\b/i, /\bgraphql\b/i, /\brest\b/i, /\bnode\.?js\b/i, /\btypescript\b/i, /\bpython\b/i] },
  { label: "Cloud & AWS", patterns: [/\baws\b/i, /\bcloud\b/i, /\bserverless\b/i, /\bcloudflare\b/i, /\bkubernetes\b/i, /\bdocker\b/i] },
  { label: "Automation", patterns: [/\bautomation\b/i, /\bworkflow\b/i, /\bdevops\b/i, /\bci\/cd\b/i] },
  { label: "Distributed Systems", patterns: [/\bdistributed\b/i, /\bmicroservices\b/i, /\bscalab/i, /\bdatabase\b/i] },
  { label: "Open Source", patterns: [/\bopen[- ]source\b/i, /\bgithub\b/i, /\bgit\b/i] }
];

const HIGH_ALIGNMENT_CATEGORIES = new Set([
  "ai_agent_competition",
  "ai_software_competition",
  "hackathon",
  "coding_challenge",
  "cloud_aws_competition",
  "open_source"
]);

export function detectMatchedSkills(text: string): string[] {
  const matched: string[] = [];
  for (const skill of SKILL_KEYWORDS) {
    if (skill.patterns.some((pattern) => pattern.test(text))) {
      matched.push(skill.label);
    }
  }
  return matched;
}

export function scoreOpportunity(
  opportunity: Opportunity,
  organiser?: Pick<Organiser, "legitimacy_status"> | null,
  evidence: EvidenceSummary[] = [],
  nowMs: number = Date.now(),
  options?: VerificationOptions & { verification?: VerificationResult }
): ScoreBreakdown {
  const verification =
    options?.verification ??
    evaluateOpportunityVerification(
      opportunity,
      organiser,
      evidence,
      nowMs,
      options
    );

  const skillText = [
    opportunity.title,
    opportunity.description ?? "",
    opportunity.skill_alignment ?? "",
    opportunity.category
  ].join("\n");
  const matchedSkills = detectMatchedSkills(skillText);

  // Hard gate: excluded or expired opportunities always score 0
  if (
    opportunity.verification_status === "excluded" ||
    opportunity.verification_status === "expired" ||
    !verification.hardGatePassed
  ) {
    const reasons =
      opportunity.exclusion_reason && verification.exclusionReasons.length === 0
        ? [opportunity.exclusion_reason]
        : verification.exclusionReasons.length > 0
          ? verification.exclusionReasons
          : [
              opportunity.verification_status === "expired"
                ? "Opportunity has expired"
                : "Failed hard eligibility gate"
            ];

    return {
      total: 0,
      eligible: false,
      verificationScore: 0,
      prizeScore: 0,
      skillScore: 0,
      practicalityScore: 0,
      organiserScore: 0,
      matchedSkills,
      missingRequirements: [],
      exclusionReasons: reasons,
      eligibleForCountries: verification.eligibleForCountries,
      excludedForCountries: verification.excludedForCountries,
      estimatedWinProbability: null,
      explanation: `Excluded from ranking: ${reasons.join("; ")}.`
    };
  }

  // 1. Verification confidence (0-25)
  const verificationScore =
    opportunity.verification_status === "confirmed"
      ? 25
      : opportunity.verification_status === "conditional"
        ? 13
        : 6;

  // 2. Prize quality & liquidity (0-25)
  let prizeScore = 0;
  const rewardLiquidityBonus: Record<Opportunity["reward_type"], number> = {
    cash: 12,
    crypto: 10,
    product: 5,
    credit: 4,
    other: 3,
    unknown: 1
  };
  prizeScore += rewardLiquidityBonus[opportunity.reward_type] ?? 1;

  const primaryAmount = opportunity.first_prize_amount ?? opportunity.prize_pool_amount ?? 0;
  if (primaryAmount >= 10000) prizeScore += 13;
  else if (primaryAmount >= 2500) prizeScore += 10;
  else if (primaryAmount >= 500) prizeScore += 7;
  else if (primaryAmount > 0) prizeScore += 4;
  prizeScore = Math.min(25, prizeScore);

  // 3. Skill alignment (0-25)
  let skillScore = Math.min(18, matchedSkills.length * 5);
  if (HIGH_ALIGNMENT_CATEGORIES.has(opportunity.category)) {
    skillScore += 7;
  }
  skillScore = Math.min(25, skillScore);

  // 4. Practicality & deadline window (0-15)
  let practicalityScore = 0;
  if (opportunity.entry_cost_amount === 0 && opportunity.additional_wagering_required === 0) {
    practicalityScore += 5;
  }
  if (opportunity.remote_payout_verified === 1) {
    practicalityScore += 5;
  } else if (opportunity.payment_method) {
    practicalityScore += 2;
  }
  if (opportunity.registration_deadline) {
    const daysLeft = (Date.parse(opportunity.registration_deadline) - nowMs) / (1000 * 60 * 60 * 24);
    if (daysLeft >= 2 && daysLeft <= 45) practicalityScore += 5;
    else if (daysLeft > 45) practicalityScore += 3;
    else if (daysLeft > 0) practicalityScore += 1;
  } else if (evidence.length > 0) {
    practicalityScore += 2;
  }

  // 5. Organiser legitimacy (0-10)
  const organiserScore =
    organiser?.legitimacy_status === "confirmed"
      ? 10
      : organiser?.legitimacy_status === "conditional"
        ? 6
        : 3;

  const total = Math.min(
    100,
    verificationScore + prizeScore + skillScore + practicalityScore + organiserScore
  );

  const summaryParts: string[] = [];
  if (opportunity.verification_status === "confirmed") {
    const regionsLabel =
      verification.eligibleForCountries.length > 0
        ? verification.eligibleForCountries.join(", ")
        : verification.targetCountries.join(", ");
    summaryParts.push(`Confirmed eligible (${regionsLabel}) and remote`);
  } else {
    summaryParts.push(`Status is ${opportunity.verification_status} (${verification.missingRequirements.length} checks remaining)`);
  }
  if (matchedSkills.length > 0) {
    summaryParts.push(`matches skills: ${matchedSkills.slice(0, 3).join(", ")}`);
  }
  if (opportunity.reward_type === "cash" || opportunity.reward_type === "crypto") {
    summaryParts.push(`offers ${opportunity.reward_type} prize`);
  } else if (opportunity.reward_type === "credit") {
    summaryParts.push("prize is credit/non-cash");
  }

  return {
    total,
    eligible: true,
    verificationScore,
    prizeScore,
    skillScore,
    practicalityScore,
    organiserScore,
    matchedSkills,
    missingRequirements: verification.missingRequirements,
    exclusionReasons: [],
    eligibleForCountries: verification.eligibleForCountries,
    excludedForCountries: verification.excludedForCountries,
    estimatedWinProbability: null,
    explanation: `${summaryParts.join("; ")}.`
  };
}
