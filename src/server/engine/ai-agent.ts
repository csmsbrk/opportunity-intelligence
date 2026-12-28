import {
  formatRegionName,
  normalizeCountryCode,
  normalizeCountryList
} from "../../shared/regions";
import type {
  Evidence,
  Opportunity,
  Organiser,
  PhilippinesEligibility,
  RemoteStatus,
  RewardType
} from "../../shared/types";
import { newId } from "../http";
import { safeFetchText } from "../safe-fetch";
import {
  getOpportunityRegionsMap,
  getUserPreferences,
  upsertOpportunityRegions,
  type OpportunityRegionMeta
} from "../routes/preferences";
import { classifyCategory } from "./discovery";
import {
  detectMatchedSkills,
  loadEvidenceMapByOpportunityIds,
  scoreOpportunity,
  type EvidenceSummary,
  type ScoreBreakdown
} from "./scorer";
import { evaluateOpportunityVerification, type VerificationResult } from "./verifier";

const USER_AGENT = "OpportunityIntelligenceAgent/0.1 (+remote-multi-region-monitor)";
const DEFAULT_AI_MODEL = "@cf/meta/llama-3.1-8b-instruct";

export interface AiExtractedFacts {
  title: string | null;
  organiser_name: string | null;
  summary: string | null;
  philippines_eligibility: PhilippinesEligibility;
  region_scope: OpportunityRegionMeta["region_scope"];
  eligible_countries: string[];
  excluded_countries: string[];
  region_evidence_quote: string | null;
  remote_status: RemoteStatus;
  all_stages_remote_verified: boolean;
  remote_evidence_quote: string | null;
  entry_cost_amount: number | null;
  additional_wagering_required: boolean | null;
  prize_pool_amount: number | null;
  prize_currency: string | null;
  reward_type: RewardType;
  remote_payout_verified: boolean;
  payment_method: string | null;
  registration_deadline: string | null;
  rules_url: string | null;
}

export interface AgentResearchResult {
  opportunity: Opportunity;
  targetCountries: string[];
  aiUsed: boolean;
  aiModel: string | null;
  extracted: AiExtractedFacts | null;
  verification: VerificationResult;
  score: ScoreBreakdown;
  evidenceAdded: number;
  pageFetched: boolean;
  fetchError?: string;
}

function stripHtmlToText(html: string): string {
  return html
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractTitleFromHtml(html: string): string | null {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!match) return null;
  const cleaned = stripHtmlToText(match[1]).slice(0, 220);
  return cleaned.length > 0 ? cleaned : null;
}

async function fetchPageText(url: string): Promise<{
  text: string;
  title: string | null;
  finalUrl: string;
}> {
  const result = await safeFetchText(url, {
    userAgent: USER_AGENT,
    accept: "text/html,application/xhtml+xml,text/plain;q=0.9",
    allowedContentTypes: ["text/html", "application/xhtml+xml", "text/plain"],
    maxBytes: 512 * 1024,
    maxRedirects: 3,
    timeoutMs: 10_000
  });

  const title = extractTitleFromHtml(result.text);
  const text = stripHtmlToText(result.text).slice(0, 10000);
  return { text, title, finalUrl: result.finalUrl };
}

function sanitizePhEligibility(val: unknown): PhilippinesEligibility {
  if (
    val === "confirmed" ||
    val === "conditional" ||
    val === "unverified" ||
    val === "excluded" ||
    val === "unknown"
  ) {
    return val;
  }
  return "unknown";
}

function sanitizeRegionScope(val: unknown): OpportunityRegionMeta["region_scope"] {
  if (val === "global" || val === "allowlist" || val === "restricted" || val === "unknown") {
    return val;
  }
  return "unknown";
}

function sanitizeCountryArray(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of val) {
    if (typeof item !== "string") continue;
    const code = normalizeCountryCode(item);
    if (code && !seen.has(code)) {
      seen.add(code);
      out.push(code);
    }
  }
  return out;
}

function sanitizeRemoteStatus(val: unknown): RemoteStatus {
  if (
    val === "fully_remote" ||
    val === "hybrid_remote_eligible" ||
    val === "in_person" ||
    val === "unknown"
  ) {
    return val;
  }
  return "unknown";
}

function sanitizeRewardType(val: unknown): RewardType {
  if (
    val === "cash" ||
    val === "crypto" ||
    val === "product" ||
    val === "credit" ||
    val === "other" ||
    val === "unknown"
  ) {
    return val;
  }
  return "unknown";
}

function parseAiJson(raw: string): AiExtractedFacts | null {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;

  try {
    const parsed = JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>;
    const deadlineRaw =
      typeof parsed.registration_deadline === "string" &&
      !Number.isNaN(Date.parse(parsed.registration_deadline))
        ? new Date(parsed.registration_deadline).toISOString()
        : null;

    const rulesUrlRaw =
      typeof parsed.rules_url === "string" && /^https?:\/\//i.test(parsed.rules_url)
        ? parsed.rules_url
        : null;

    const quoteRaw =
      typeof parsed.region_evidence_quote === "string" && parsed.region_evidence_quote.trim()
        ? parsed.region_evidence_quote.trim().slice(0, 500)
        : typeof parsed.philippines_evidence_quote === "string" &&
            parsed.philippines_evidence_quote.trim()
          ? parsed.philippines_evidence_quote.trim().slice(0, 500)
          : null;

    return {
      title:
        typeof parsed.title === "string" && parsed.title.trim()
          ? parsed.title.trim().slice(0, 250)
          : null,
      organiser_name:
        typeof parsed.organiser_name === "string" && parsed.organiser_name.trim()
          ? parsed.organiser_name.trim().slice(0, 150)
          : null,
      summary:
        typeof parsed.summary === "string" && parsed.summary.trim()
          ? parsed.summary.trim().slice(0, 1200)
          : null,
      philippines_eligibility: sanitizePhEligibility(parsed.philippines_eligibility),
      region_scope: sanitizeRegionScope(parsed.region_scope),
      eligible_countries: sanitizeCountryArray(parsed.eligible_countries),
      excluded_countries: sanitizeCountryArray(parsed.excluded_countries),
      region_evidence_quote: quoteRaw,
      remote_status: sanitizeRemoteStatus(parsed.remote_status),
      all_stages_remote_verified: Boolean(parsed.all_stages_remote_verified),
      remote_evidence_quote:
        typeof parsed.remote_evidence_quote === "string" && parsed.remote_evidence_quote.trim()
          ? parsed.remote_evidence_quote.trim().slice(0, 500)
          : null,
      entry_cost_amount:
        typeof parsed.entry_cost_amount === "number" &&
        Number.isFinite(parsed.entry_cost_amount) &&
        parsed.entry_cost_amount >= 0
          ? parsed.entry_cost_amount
          : null,
      additional_wagering_required:
        typeof parsed.additional_wagering_required === "boolean"
          ? parsed.additional_wagering_required
          : null,
      prize_pool_amount:
        typeof parsed.prize_pool_amount === "number" &&
        Number.isFinite(parsed.prize_pool_amount) &&
        parsed.prize_pool_amount >= 0
          ? parsed.prize_pool_amount
          : null,
      prize_currency:
        typeof parsed.prize_currency === "string" && parsed.prize_currency.trim()
          ? parsed.prize_currency.trim().slice(0, 12).toUpperCase()
          : null,
      reward_type: sanitizeRewardType(parsed.reward_type),
      remote_payout_verified: Boolean(parsed.remote_payout_verified),
      payment_method:
        typeof parsed.payment_method === "string" && parsed.payment_method.trim()
          ? parsed.payment_method.trim().slice(0, 160)
          : null,
      registration_deadline: deadlineRaw,
      rules_url: rulesUrlRaw
    };
  } catch {
    return null;
  }
}

async function analyzeWithWorkersAi(
  ai: Ai,
  url: string,
  pageText: string,
  targetCountries: string[]
): Promise<AiExtractedFacts | null> {
  const targetList = targetCountries.map((c) => `${c} (${formatRegionName(c)})`).join(", ");

  const systemPrompt = `You are a strict compliance and opportunity research analyst for a developer evaluating remote, free (0 budget) online competitions.
The user's target countries/regions are: ${targetList}.
Analyze the provided webpage text and extract ONLY facts directly supported by the text.
NEVER guess or assume country eligibility, free entry, no wagering, or remote payout if the text does not explicitly mention it.
Return ONLY a single valid JSON object with these exact keys:
{
  "title": string | null,
  "organiser_name": string | null,
  "summary": string | null,
  "philippines_eligibility": "confirmed" | "conditional" | "unverified" | "excluded" | "unknown",
  "region_scope": "global" | "allowlist" | "restricted" | "unknown",
  "eligible_countries": string[],
  "excluded_countries": string[],
  "region_evidence_quote": string | null,
  "remote_status": "fully_remote" | "hybrid_remote_eligible" | "in_person" | "unknown",
  "all_stages_remote_verified": boolean,
  "remote_evidence_quote": string | null,
  "entry_cost_amount": number | null,
  "additional_wagering_required": boolean | null,
  "prize_pool_amount": number | null,
  "prize_currency": string | null,
  "reward_type": "cash" | "crypto" | "product" | "credit" | "other" | "unknown",
  "remote_payout_verified": boolean,
  "payment_method": string | null,
  "registration_deadline": string | null,
  "rules_url": string | null
}
Rules:
- Use 2-letter ISO country codes (e.g. "PH", "US", "SG", "GB", "CA", "EU", "GLOBAL") in eligible_countries and excluded_countries.
- Set region_scope="global" if open worldwide (except standard OFAC/sanctioned countries); "allowlist" if restricted to a specific list of countries; "restricted" if limited to one country/region.
- Set entry_cost_amount=0 ONLY if text explicitly states free entry / no purchase necessary / $0 fee; otherwise return null.
- Set additional_wagering_required=false ONLY if text explicitly states no purchase, deposit, or wagering is required; true if deposits/bets/wagering/subscriptions are required; otherwise return null.
- Set registration_deadline as ISO-8601 date if explicitly stated, else null.`;

  const result = (await ai.run(DEFAULT_AI_MODEL, {
    messages: [
      { role: "system", content: systemPrompt },
      {
        role: "user",
        content: `URL: ${url}\n\nWEBPAGE TEXT:\n${pageText.slice(0, 8000)}`
      }
    ],
    max_tokens: 750,
    temperature: 0.1
  })) as { response?: string };

  if (!result || typeof result.response !== "string") return null;
  return parseAiJson(result.response);
}

export async function researchOpportunityWithAgent(
  db: D1Database,
  ai: Ai | undefined,
  input: { opportunityId?: string; url?: string; countries?: string[] }
): Promise<AgentResearchResult> {
  const prefs = await getUserPreferences(db);
  const targetCountries = input.countries
    ? normalizeCountryList(input.countries)
    : prefs.targetCountries;

  let existing: Opportunity | null = null;

  if (input.opportunityId) {
    existing = await db
      .prepare("SELECT * FROM opportunities WHERE id = ?")
      .bind(input.opportunityId)
      .first<Opportunity>();
    if (!existing) {
      throw new Error(`Opportunity '${input.opportunityId}' not found`);
    }
  } else if (input.url) {
    existing = await db
      .prepare("SELECT * FROM opportunities WHERE official_url = ? LIMIT 1")
      .bind(input.url)
      .first<Opportunity>();
  }

  const targetUrl = existing?.rules_url || existing?.official_url || input.url;
  if (!targetUrl) {
    throw new Error("Either 'opportunityId' or 'url' is required");
  }

  let pageText = "";
  let pageTitle: string | null = null;
  let pageFetched = false;
  let fetchError: string | undefined;

  try {
    const fetched = await fetchPageText(targetUrl);
    pageText = fetched.text;
    pageTitle = fetched.title;
    pageFetched = true;
  } catch (err) {
    fetchError = err instanceof Error ? err.message : "Failed to fetch page";
  }

  let extracted: AiExtractedFacts | null = null;
  let aiUsed = false;

  if (ai && pageFetched && pageText.length > 80) {
    try {
      extracted = await analyzeWithWorkersAi(ai, targetUrl, pageText, targetCountries);
      aiUsed = extracted !== null;
    } catch {
      aiUsed = false;
    }
  }

  let organiserId = existing?.organiser_id ?? null;
  if (!organiserId && extracted?.organiser_name) {
    const foundOrg = await db
      .prepare("SELECT id FROM organisers WHERE LOWER(name) = LOWER(?) LIMIT 1")
      .bind(extracted.organiser_name)
      .first<{ id: string }>();
    if (foundOrg) {
      organiserId = foundOrg.id;
    } else {
      organiserId = newId();
      await db
        .prepare(
          `INSERT INTO organisers (id, name, legitimacy_status, notes)
           VALUES (?, ?, 'unverified', 'Identified by Workers AI agent')`
        )
        .bind(organiserId, extracted.organiser_name)
        .run();
    }
  }

  const title =
    extracted?.title ||
    existing?.title ||
    pageTitle ||
    new URL(targetUrl).hostname;

  const description =
    extracted?.summary || existing?.description || (pageText ? pageText.slice(0, 600) : null);
  const category = existing?.category || classifyCategory(`${title} ${description ?? ""}`);
  const matchedSkills = detectMatchedSkills(`${title} ${description ?? ""} ${category}`);
  const skillAlignment =
    matchedSkills.length > 0 ? matchedSkills.join(", ") : existing?.skill_alignment ?? null;

  const candidateFields = {
    title,
    description,
    rules_url: extracted?.rules_url ?? existing?.rules_url ?? null,
    entry_cost_amount:
      extracted?.entry_cost_amount !== undefined && extracted.entry_cost_amount !== null
        ? extracted.entry_cost_amount
        : existing?.entry_cost_amount ?? null,
    additional_wagering_required:
      extracted?.additional_wagering_required !== undefined &&
      extracted.additional_wagering_required !== null
        ? extracted.additional_wagering_required
          ? 1
          : 0
        : existing?.additional_wagering_required ?? null,
    philippines_eligibility:
      extracted && extracted.philippines_eligibility !== "unknown"
        ? extracted.philippines_eligibility
        : existing?.philippines_eligibility ?? "unknown",
    remote_status:
      extracted && extracted.remote_status !== "unknown"
        ? extracted.remote_status
        : existing?.remote_status ?? "unknown",
    all_stages_remote_verified: extracted?.all_stages_remote_verified
      ? 1
      : existing?.all_stages_remote_verified ?? 0,
    remote_payout_verified: extracted?.remote_payout_verified
      ? 1
      : existing?.remote_payout_verified ?? 0,
    registration_deadline:
      extracted?.registration_deadline ?? existing?.registration_deadline ?? null,
    withdrawal_conditions: existing?.withdrawal_conditions ?? null,
    payment_method: extracted?.payment_method ?? existing?.payment_method ?? null
  };

  const organiser = organiserId
    ? await db
        .prepare("SELECT * FROM organisers WHERE id = ?")
        .bind(organiserId)
        .first<Organiser>()
    : null;

  const existingEvidence = existing
    ? (
        await db
          .prepare("SELECT * FROM evidence WHERE opportunity_id = ?")
          .bind(existing.id)
          .all<Evidence>()
      ).results ?? []
    : [];

  const regionsMap = await getOpportunityRegionsMap(db);
  const existingRegionMeta = existing ? regionsMap.get(existing.id) ?? null : null;

  const nextRegionMeta: OpportunityRegionMeta | null = extracted
    ? {
        opportunity_id: existing?.id ?? "",
        region_scope:
          extracted.region_scope !== "unknown"
            ? extracted.region_scope
            : existingRegionMeta?.region_scope ?? "unknown",
        eligible_countries:
          extracted.eligible_countries.length > 0
            ? extracted.eligible_countries
            : existingRegionMeta?.eligible_countries ?? [],
        excluded_countries:
          extracted.excluded_countries.length > 0
            ? extracted.excluded_countries
            : existingRegionMeta?.excluded_countries ?? []
      }
    : existingRegionMeta;

  const newEvidence: EvidenceSummary[] = [];
  if (extracted?.region_evidence_quote) {
    newEvidence.push({
      claim: `Region eligibility (${extracted.region_scope}): eligible=[${extracted.eligible_countries.join(", ")}] excluded=[${extracted.excluded_countries.join(", ")}]`,
      evidence_text: extracted.region_evidence_quote,
      confidence: "medium"
    });
  }
  if (extracted?.remote_evidence_quote) {
    newEvidence.push({
      claim: `Remote participation: ${extracted.remote_status}`,
      evidence_text: extracted.remote_evidence_quote,
      confidence: "medium"
    });
  }

  const combinedEvidence: EvidenceSummary[] = [...existingEvidence, ...newEvidence];
  const nowMs = Date.now();
  const verification = evaluateOpportunityVerification(
    candidateFields,
    organiser,
    combinedEvidence,
    nowMs,
    { targetCountries, regionMeta: nextRegionMeta }
  );

  const oppId = existing?.id ?? newId();
  const exclusionReason =
    verification.exclusionReasons.length > 0
      ? verification.exclusionReasons.join("; ")
      : null;

  const statements: D1PreparedStatement[] = [];
  let evidenceAdded = 0;

  if (existing) {
    statements.push(
      db
        .prepare(
          `UPDATE opportunities
           SET title = ?,
               organiser_id = ?,
               description = ?,
               rules_url = ?,
               prize_pool_amount = COALESCE(?, prize_pool_amount),
               prize_currency = COALESCE(?, prize_currency),
               reward_type = CASE WHEN ? != 'unknown' THEN ? ELSE reward_type END,
               entry_cost_amount = ?,
               additional_wagering_required = ?,
               philippines_eligibility = ?,
               remote_status = ?,
               all_stages_remote_verified = ?,
               remote_payout_verified = ?,
               payment_method = COALESCE(?, payment_method),
               registration_deadline = COALESCE(?, registration_deadline),
               verification_status = ?,
               exclusion_reason = ?,
               skill_alignment = ?,
               last_verified_at = CURRENT_TIMESTAMP,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`
        )
        .bind(
          title,
          organiserId,
          description,
          candidateFields.rules_url,
          extracted?.prize_pool_amount ?? null,
          extracted?.prize_currency ?? null,
          extracted?.reward_type ?? "unknown",
          extracted?.reward_type ?? "unknown",
          candidateFields.entry_cost_amount,
          candidateFields.additional_wagering_required,
          verification.philippinesEligibility,
          verification.remoteStatus,
          candidateFields.all_stages_remote_verified,
          candidateFields.remote_payout_verified,
          candidateFields.payment_method,
          candidateFields.registration_deadline,
          verification.recommendedStatus,
          exclusionReason,
          skillAlignment,
          oppId
        )
    );

    if (verification.recommendedStatus !== existing.verification_status) {
      statements.push(
        db
          .prepare(
            `INSERT INTO opportunity_history (id, opportunity_id, previous_status, new_status, change_reason)
             VALUES (?, ?, ?, ?, ?)`
          )
          .bind(
            newId(),
            oppId,
            existing.verification_status,
            verification.recommendedStatus,
            aiUsed
              ? `Workers AI agent verified page for [${targetCountries.join(", ")}]`
              : `Rule-based verification for [${targetCountries.join(", ")}]`
          )
      );
    }
  } else {
    statements.push(
      db
        .prepare(
          `INSERT INTO opportunities (
            id, title, organiser_id, category, official_url, rules_url, description,
            prize_pool_amount, prize_currency, reward_type, entry_cost_amount,
            entry_cost_currency, additional_wagering_required, philippines_eligibility,
            remote_status, all_stages_remote_verified, remote_payout_verified,
            payment_method, registration_deadline, verification_status,
            exclusion_reason, skill_alignment, last_verified_at
          ) VALUES (
            ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PHP', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP
          )`
        )
        .bind(
          oppId,
          title,
          organiserId,
          category,
          input.url ?? targetUrl,
          candidateFields.rules_url,
          description,
          extracted?.prize_pool_amount ?? null,
          extracted?.prize_currency ?? null,
          extracted?.reward_type ?? "unknown",
          candidateFields.entry_cost_amount,
          candidateFields.additional_wagering_required,
          verification.philippinesEligibility,
          verification.remoteStatus,
          candidateFields.all_stages_remote_verified,
          candidateFields.remote_payout_verified,
          candidateFields.payment_method,
          candidateFields.registration_deadline,
          verification.recommendedStatus,
          exclusionReason,
          skillAlignment
        )
    );
    statements.push(
      db
        .prepare(
          `INSERT INTO opportunity_history (id, opportunity_id, previous_status, new_status, change_reason)
           VALUES (?, ?, NULL, ?, ?)`
        )
        .bind(
          newId(),
          oppId,
          verification.recommendedStatus,
          aiUsed
            ? `Researched by Workers AI agent for [${targetCountries.join(", ")}]`
            : `Added by agent for [${targetCountries.join(", ")}]`
        )
    );
  }

  if (extracted?.region_evidence_quote) {
    statements.push(
      db
        .prepare(
          `INSERT INTO evidence (id, opportunity_id, source_url, source_type, claim, evidence_text, confidence)
           VALUES (?, ?, ?, 'ai_page_analysis', ?, ?, 'medium')`
        )
        .bind(
          newId(),
          oppId,
          targetUrl,
          `Region eligibility (${extracted.region_scope}): eligible=[${extracted.eligible_countries.join(", ")}] excluded=[${extracted.excluded_countries.join(", ")}]`,
          extracted.region_evidence_quote
        )
    );
    evidenceAdded++;
  }

  if (extracted?.remote_evidence_quote) {
    statements.push(
      db
        .prepare(
          `INSERT INTO evidence (id, opportunity_id, source_url, source_type, claim, evidence_text, confidence)
           VALUES (?, ?, ?, 'ai_page_analysis', ?, ?, 'medium')`
        )
        .bind(
          newId(),
          oppId,
          targetUrl,
          `Remote participation: ${extracted.remote_status}`,
          extracted.remote_evidence_quote
        )
    );
    evidenceAdded++;
  }

  await db.batch(statements);

  if (nextRegionMeta) {
    await upsertOpportunityRegions(db, {
      ...nextRegionMeta,
      opportunity_id: oppId
    });
  }

  const updated = (await db
    .prepare("SELECT * FROM opportunities WHERE id = ?")
    .bind(oppId)
    .first<Opportunity>())!;

  const score = scoreOpportunity(
    updated,
    organiser,
    combinedEvidence,
    nowMs,
    { targetCountries, regionMeta: nextRegionMeta }
  );

  return {
    opportunity: updated,
    targetCountries,
    aiUsed,
    aiModel: aiUsed ? DEFAULT_AI_MODEL : null,
    extracted,
    verification,
    score,
    evidenceAdded,
    pageFetched,
    fetchError
  };
}

export async function generateAgentBriefing(
  db: D1Database,
  ai: Ai | undefined,
  options?: { maxAnalyze?: number; limit?: number; countries?: string[] }
): Promise<{
  generatedAt: string;
  targetCountries: string[];
  analyzedCount: number;
  summary: {
    confirmed: number;
    conditional: number;
    unverified: number;
    excluded: number;
    expired: number;
  };
  topOpportunities: Array<{
    id: string;
    title: string;
    status: string;
    category: string;
    official_url: string;
    prize: string;
    deadline: string | null;
    score: number;
    eligibleForCountries: string[];
    matchedSkills: string[];
    missingRequirements: string[];
    explanation: string;
  }>;
  markdown: string;
}> {
  const prefs = await getUserPreferences(db);
  const targetCountries = options?.countries
    ? normalizeCountryList(options.countries)
    : prefs.targetCountries;

  const maxAnalyze = Math.min(Math.max(options?.maxAnalyze ?? 0, 0), 5);
  let analyzedCount = 0;

  if (ai && maxAnalyze > 0) {
    const candidates = await db
      .prepare(
        `SELECT id FROM opportunities
         WHERE verification_status IN ('unverified', 'conditional')
           AND last_verified_at IS NULL
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .bind(maxAnalyze)
      .all<{ id: string }>();

    for (const row of candidates.results ?? []) {
      try {
        await researchOpportunityWithAgent(db, ai, {
          opportunityId: row.id,
          countries: targetCountries
        });
        analyzedCount++;
      } catch {
        // continue with remaining items
      }
    }
  }

  const limit = Math.min(Math.max(options?.limit ?? 10, 1), 25);
  const [rows, regionsMap] = await Promise.all([
    db
      .prepare(
        `SELECT
          o.*,
          org.legitimacy_status AS organiser_legitimacy
         FROM opportunities o
         LEFT JOIN organisers org ON org.id = o.organiser_id
         WHERE o.verification_status IN ('confirmed', 'conditional', 'unverified')
         LIMIT 100`
      )
      .all<
        Opportunity & {
          organiser_legitimacy: Organiser["legitimacy_status"] | null;
        }
      >(),
    getOpportunityRegionsMap(db)
  ]);

  const candidateRows = rows.results ?? [];
  const evidenceMap = await loadEvidenceMapByOpportunityIds(
    db,
    candidateRows.map((row) => row.id)
  );
  const nowMs = Date.now();

  const scored = candidateRows
    .map((row) => ({
      row,
      score: scoreOpportunity(
        row,
        row.organiser_legitimacy ? { legitimacy_status: row.organiser_legitimacy } : null,
        evidenceMap.get(row.id) ?? [],
        nowMs,
        { targetCountries, regionMeta: regionsMap.get(row.id) ?? null }
      )
    }))
    .filter((entry) => entry.score.eligible)
    .sort((a, b) => b.score.total - a.score.total)
    .slice(0, limit);

  const counts = await db
    .prepare(
      `SELECT
        (SELECT COUNT(*) FROM opportunities WHERE verification_status = 'confirmed') AS confirmed,
        (SELECT COUNT(*) FROM opportunities WHERE verification_status = 'conditional') AS conditional,
        (SELECT COUNT(*) FROM opportunities WHERE verification_status = 'unverified') AS unverified,
        (SELECT COUNT(*) FROM opportunities WHERE verification_status = 'excluded') AS excluded,
        (SELECT COUNT(*) FROM opportunities WHERE verification_status = 'expired') AS expired`
    )
    .first<{
      confirmed: number;
      conditional: number;
      unverified: number;
      excluded: number;
      expired: number;
    }>();

  const summary = counts ?? {
    confirmed: 0,
    conditional: 0,
    unverified: 0,
    excluded: 0,
    expired: 0
  };

  const topOpportunities = scored.map(({ row, score }) => ({
    id: row.id,
    title: row.title,
    status: row.verification_status,
    category: row.category,
    official_url: row.official_url,
    prize:
      row.prize_pool_amount !== null
        ? `${row.prize_currency ?? ""} ${row.prize_pool_amount.toLocaleString()} (${row.reward_type})`.trim()
        : `Unlisted (${row.reward_type})`,
    deadline: row.registration_deadline,
    score: score.total,
    eligibleForCountries: score.eligibleForCountries,
    matchedSkills: score.matchedSkills,
    missingRequirements: score.missingRequirements,
    explanation: score.explanation
  }));

  const targetNames = targetCountries.map(formatRegionName).join(", ");
  const lines: string[] = [
    `# Opportunity Intelligence Briefing (${targetNames})`,
    `Status counts — Confirmed: **${summary.confirmed}** | Conditional: **${summary.conditional}** | Unverified: **${summary.unverified}** | Excluded: **${summary.excluded}** | Expired: **${summary.expired}**`,
    ""
  ];

  if (topOpportunities.length === 0) {
    lines.push(`No eligible opportunities found for ${targetNames}.`);
  } else {
    topOpportunities.forEach((o, i) => {
      lines.push(
        `${i + 1}. **[${o.title}](${o.official_url})** — Score **${o.score}/100** | \`${o.status.toUpperCase()}\` | Prize: ${o.prize}${o.deadline ? ` | Deadline: ${o.deadline.slice(0, 10)}` : ""}`
      );
      if (o.eligibleForCountries.length > 0) {
        lines.push(`   - Eligible for: ${o.eligibleForCountries.join(", ")}`);
      }
      if (o.matchedSkills.length > 0) {
        lines.push(`   - Skills: ${o.matchedSkills.join(", ")}`);
      }
      if (o.missingRequirements.length > 0) {
        lines.push(`   - Needs check: ${o.missingRequirements.join("; ")}`);
      }
    });
  }

  return {
    generatedAt: new Date().toISOString(),
    targetCountries,
    analyzedCount,
    summary,
    topOpportunities,
    markdown: lines.join("\n")
  };
}
