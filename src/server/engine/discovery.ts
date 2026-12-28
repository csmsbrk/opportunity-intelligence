import type {
  DiscoverySource,
  Evidence,
  Opportunity,
  OpportunityCategory,
  Organiser,
  RemoteStatus,
  RewardType
} from "../../shared/types";
import { newId } from "../http";
import { getOpportunityRegionsMap, getUserPreferences } from "../routes/preferences";
import { getAllowedHostsForSourceType, safeFetchText } from "../safe-fetch";
import { detectMatchedSkills } from "./scorer";
import { evaluateOpportunityVerification } from "./verifier";

const USER_AGENT = "OpportunityIntelligence/0.1 (+remote-ph-monitor)";

export interface SeedSourceSpec {
  name: string;
  source_url: string;
  source_type: "devpost_api" | "github_api" | "rss";
}

export const DEFAULT_DISCOVERY_SOURCES: SeedSourceSpec[] = [
  {
    name: "Devpost Online Hackathons (Open)",
    source_url:
      "https://devpost.com/api/v1/hackathons?status[]=open&challenge_type[]=online&order_by=deadline",
    source_type: "devpost_api"
  },
  {
    name: "GitHub Public AI & Coding Competitions",
    source_url:
      "https://api.github.com/search/repositories?q=(hackathon+OR+%22ai+competition%22+OR+%22coding+challenge%22)+prize+online&sort=updated&order=desc&per_page=15",
    source_type: "github_api"
  },
  {
    name: "Devpost Hackathons RSS Feed",
    source_url: "https://devpost.com/hackathons.rss",
    source_type: "rss"
  }
];

export interface DiscoveredCandidate {
  title: string;
  organiserName: string | null;
  organiserUrl: string | null;
  officialUrl: string;
  rulesUrl: string | null;
  description: string | null;
  prizePoolAmount: number | null;
  prizeCurrency: string | null;
  rewardType: RewardType;
  remoteStatus: RemoteStatus;
  registrationDeadline: string | null;
  category: OpportunityCategory;
  evidenceClaim: string;
  evidenceText: string | null;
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

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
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

export function classifyCategory(text: string): OpportunityCategory {
  if (/\bagentic\b|\bai agent\b|\bautonomous agent\b/i.test(text)) return "ai_agent_competition";
  if (/\baws\b|\bcloud\b|\bcloudflare\b|\bazure\b|\bgcp\b|\bserverless\b/i.test(text)) {
    return "cloud_aws_competition";
  }
  if (/\bhackathon\b/i.test(text)) return "hackathon";
  if (/\bopen[- ]source\b|\bgsoc\b|\bholopin\b|\bhacktoberfest\b/i.test(text)) return "open_source";
  if (/\bcoding challenge\b|\balgorithm\b|\bcompetitive programming\b/i.test(text)) {
    return "coding_challenge";
  }
  if (/\bai\b|\bllm\b|\bmachine learning\b|\bgenerative\b|\bsoftware\b/i.test(text)) {
    return "ai_software_competition";
  }
  if (/\bcreator\b|\bvideo contest\b|\bdesign contest\b/i.test(text)) return "creator_competition";
  if (/\bgiveaway\b|\bprize draw\b|\bsweepstakes\b/i.test(text)) return "giveaway";
  if (/\btournament\b|\besports\b/i.test(text)) return "skill_tournament";
  if (/\bcash prize\b/i.test(text)) return "online_cash_competition";
  return "other";
}

function parsePrizeAmount(raw: string | null | undefined): {
  amount: number | null;
  currency: string | null;
  rewardType: RewardType;
} {
  if (!raw) return { amount: null, currency: null, rewardType: "unknown" };
  const cleaned = decodeHtmlEntities(raw);
  const match = cleaned.match(/(US\$|\$|USD|PHP|₱|EUR|€|GBP|£)\s*([\d,]+(?:\.\d+)?)/i);
  if (!match) {
    return {
      amount: null,
      currency: null,
      rewardType: /\bcredit/i.test(cleaned) ? "credit" : "unknown"
    };
  }
  const symbol = match[1].toUpperCase();
  const amount = Number(match[2].replace(/,/g, ""));
  let currency = "USD";
  if (symbol === "PHP" || symbol === "₱") currency = "PHP";
  else if (symbol === "EUR" || symbol === "€") currency = "EUR";
  else if (symbol === "GBP" || symbol === "£") currency = "GBP";

  const rewardType: RewardType = /\bcredit/i.test(cleaned)
    ? "credit"
    : /\bcrypto|usdc|usdt|eth|btc\b/i.test(cleaned)
      ? "crypto"
      : "cash";

  return {
    amount: Number.isFinite(amount) ? amount : null,
    currency,
    rewardType
  };
}

function parseLooseDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = decodeHtmlEntities(raw);
  // Handle ranges like "Dec 01, 2026 - Jan 15, 2027" by taking the end date
  const parts = cleaned.split(/\s+[-–—]\s+/);
  const target = parts[parts.length - 1]?.trim();
  if (!target) return null;
  const parsed = Date.parse(target);
  if (Number.isNaN(parsed)) return null;
  return new Date(parsed).toISOString();
}

export function parseFeedXml(xml: string): Array<{
  title: string;
  link: string;
  description: string | null;
  pubDate: string | null;
}> {
  const items: Array<{
    title: string;
    link: string;
    description: string | null;
    pubDate: string | null;
  }> = [];

  const extractTag = (block: string, tag: string): string | null => {
    const match = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"));
    return match ? decodeHtmlEntities(match[1]) : null;
  };

  const rssMatches = xml.match(/<item\b[\s\S]*?<\/item>/gi) ?? [];
  for (const block of rssMatches) {
    const title = extractTag(block, "title");
    const link = extractTag(block, "link");
    if (!title || !link) continue;
    items.push({
      title,
      link,
      description: extractTag(block, "description") ?? extractTag(block, "content:encoded"),
      pubDate: extractTag(block, "pubDate")
    });
  }

  if (items.length > 0) return items;

  const atomMatches = xml.match(/<entry\b[\s\S]*?<\/entry>/gi) ?? [];
  for (const block of atomMatches) {
    const title = extractTag(block, "title");
    const linkAttr = block.match(/<link[^>]*href=["']([^"']+)["'][^>]*\/?>/i)?.[1] ?? null;
    const link = linkAttr ?? extractTag(block, "link");
    if (!title || !link) continue;
    items.push({
      title,
      link,
      description: extractTag(block, "summary") ?? extractTag(block, "content"),
      pubDate: extractTag(block, "updated") ?? extractTag(block, "published")
    });
  }

  return items;
}

interface DevpostHackathon {
  title?: string;
  url?: string;
  organization_name?: string;
  prize_amount?: string;
  submission_period_dates?: string;
  displayed_location?: { location?: string };
  themes?: Array<{ name?: string }>;
  open_state?: string;
}

async function fetchDevpostSource(sourceUrl: string): Promise<DiscoveredCandidate[]> {
  const { text } = await safeFetchText(sourceUrl, {
    userAgent: USER_AGENT,
    accept: "application/json",
    allowedContentTypes: ["application/json"],
    allowedHosts: getAllowedHostsForSourceType("devpost_api"),
    maxBytes: 512 * 1024,
    maxRedirects: 3,
    timeoutMs: 10_000
  });
  const data = JSON.parse(text) as { hackathons?: DevpostHackathon[] };
  const list = data.hackathons ?? [];

  const candidates: DiscoveredCandidate[] = [];
  for (const item of list.slice(0, 25)) {
    if (!item.title || !item.url) continue;
    const themes = (item.themes ?? []).map((t) => t.name).filter(Boolean).join(", ");
    const location = item.displayed_location?.location ?? "";
    const isOnline = /online/i.test(location);
    const prize = parsePrizeAmount(item.prize_amount);
    const description = [
      themes ? `Themes: ${themes}.` : null,
      location ? `Location: ${location}.` : null,
      item.submission_period_dates ? `Submission window: ${item.submission_period_dates}.` : null,
      item.prize_amount ? `Advertised prize pool: ${decodeHtmlEntities(item.prize_amount)}.` : null
    ]
      .filter(Boolean)
      .join(" ");

    candidates.push({
      title: decodeHtmlEntities(item.title),
      organiserName: item.organization_name ? decodeHtmlEntities(item.organization_name) : null,
      organiserUrl: null,
      officialUrl: item.url,
      rulesUrl: `${item.url.replace(/\/+$/, "")}/rules`,
      description,
      prizePoolAmount: prize.amount,
      prizeCurrency: prize.currency,
      rewardType: prize.rewardType,
      remoteStatus: isOnline ? "fully_remote" : "unknown",
      registrationDeadline: parseLooseDate(item.submission_period_dates),
      category: classifyCategory(`${item.title} ${themes}`),
      evidenceClaim: `Discovered via Devpost API (${isOnline ? "listed as Online" : "location unverified"})`,
      evidenceText: description || null
    });
  }

  return candidates;
}

interface GitHubRepo {
  full_name?: string;
  name?: string;
  html_url?: string;
  homepage?: string | null;
  description?: string | null;
  topics?: string[];
  owner?: { login?: string; html_url?: string };
}

async function fetchGitHubSource(sourceUrl: string): Promise<DiscoveredCandidate[]> {
  const { text } = await safeFetchText(sourceUrl, {
    userAgent: USER_AGENT,
    accept: "application/vnd.github+json",
    allowedContentTypes: ["application/json"],
    allowedHosts: getAllowedHostsForSourceType("github_api"),
    maxBytes: 512 * 1024,
    maxRedirects: 3,
    timeoutMs: 10_000
  });
  const data = JSON.parse(text) as { items?: GitHubRepo[] };
  const repos = data.items ?? [];

  const candidates: DiscoveredCandidate[] = [];
  for (const repo of repos.slice(0, 15)) {
    if (!repo.html_url || !repo.name) continue;
    const topics = (repo.topics ?? []).join(", ");
    const desc = [repo.description, topics ? `Topics: ${topics}` : null]
      .filter(Boolean)
      .join(" | ");
    const combined = `${repo.name} ${desc}`;
    const prize = parsePrizeAmount(desc);

    candidates.push({
      title: repo.full_name ?? repo.name,
      organiserName: repo.owner?.login ?? null,
      organiserUrl: repo.owner?.html_url ?? null,
      officialUrl: repo.homepage && /^https?:\/\//i.test(repo.homepage) ? repo.homepage : repo.html_url,
      rulesUrl: repo.html_url,
      description: desc || null,
      prizePoolAmount: prize.amount,
      prizeCurrency: prize.currency,
      rewardType: prize.rewardType,
      remoteStatus: /\bonline|remote|virtual\b/i.test(combined) ? "fully_remote" : "unknown",
      registrationDeadline: null,
      category: classifyCategory(combined),
      evidenceClaim: "Discovered via GitHub public search API",
      evidenceText: desc || null
    });
  }

  return candidates;
}

async function fetchRssSource(sourceUrl: string): Promise<DiscoveredCandidate[]> {
  const { text: xml } = await safeFetchText(sourceUrl, {
    userAgent: USER_AGENT,
    accept: "application/rss+xml, application/atom+xml, application/xml, text/xml",
    allowedContentTypes: [
      "application/rss+xml",
      "application/atom+xml",
      "application/xml",
      "text/xml"
    ],
    maxBytes: 512 * 1024,
    maxRedirects: 3,
    timeoutMs: 10_000
  });
  const entries = parseFeedXml(xml);

  return entries.slice(0, 25).map((entry) => {
    const combined = `${entry.title} ${entry.description ?? ""}`;
    const prize = parsePrizeAmount(combined);
    return {
      title: entry.title,
      organiserName: null,
      organiserUrl: null,
      officialUrl: entry.link,
      rulesUrl: null,
      description: entry.description,
      prizePoolAmount: prize.amount,
      prizeCurrency: prize.currency,
      rewardType: prize.rewardType,
      remoteStatus: /\bonline|remote|virtual\b/i.test(combined) ? "fully_remote" : "unknown",
      registrationDeadline: null,
      category: classifyCategory(combined),
      evidenceClaim: "Discovered via public RSS/Atom feed",
      evidenceText: entry.description
    };
  });
}

async function fetchCandidatesForSource(source: DiscoverySource): Promise<DiscoveredCandidate[]> {
  if (source.source_type === "devpost_api") {
    return fetchDevpostSource(source.source_url);
  }
  if (source.source_type === "github_api") {
    return fetchGitHubSource(source.source_url);
  }
  if (source.source_type === "rss" || source.source_type === "atom") {
    return fetchRssSource(source.source_url);
  }
  throw new Error(`Unsupported source_type '${source.source_type}'`);
}

async function findOrCreateOrganiser(
  db: D1Database,
  name: string | null,
  websiteUrl: string | null
): Promise<string | null> {
  if (!name) return null;
  const existing = await db
    .prepare("SELECT id FROM organisers WHERE LOWER(name) = LOWER(?) LIMIT 1")
    .bind(name)
    .first<{ id: string }>();

  if (existing) return existing.id;

  const id = newId();
  await db
    .prepare(
      `INSERT INTO organisers (id, name, website_url, legitimacy_status, notes)
       VALUES (?, ?, ?, 'unverified', 'Auto-created during discovery')`
    )
    .bind(id, name, websiteUrl)
    .run();
  return id;
}

export async function seedDefaultSources(db: D1Database): Promise<{
  seeded: number;
  existing: number;
}> {
  let seeded = 0;
  let existing = 0;

  for (const spec of DEFAULT_DISCOVERY_SOURCES) {
    const found = await db
      .prepare("SELECT id FROM discovery_sources WHERE source_url = ?")
      .bind(spec.source_url)
      .first<{ id: string }>();

    if (found) {
      existing++;
      continue;
    }

    await db
      .prepare(
        `INSERT INTO discovery_sources (id, name, source_url, source_type, enabled)
         VALUES (?, ?, ?, ?, 1)`
      )
      .bind(newId(), spec.name, spec.source_url, spec.source_type)
      .run();
    seeded++;
  }

  return { seeded, existing };
}

export async function expirePastDeadlineOpportunities(db: D1Database): Promise<number> {
  const nowIso = new Date().toISOString();
  const expiredRows = await db
    .prepare(
      `SELECT id, verification_status
       FROM opportunities
       WHERE verification_status IN ('confirmed', 'conditional', 'unverified')
         AND registration_deadline IS NOT NULL
         AND registration_deadline < ?`
    )
    .bind(nowIso)
    .all<{ id: string; verification_status: string }>();

  const rows = expiredRows.results ?? [];
  if (rows.length === 0) return 0;

  const statements: D1PreparedStatement[] = [];
  for (const row of rows) {
    statements.push(
      db
        .prepare(
          `UPDATE opportunities
           SET verification_status = 'expired', updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`
        )
        .bind(row.id)
    );
    statements.push(
      db
        .prepare(
          `INSERT INTO opportunity_history (id, opportunity_id, previous_status, new_status, change_reason)
           VALUES (?, ?, ?, 'expired', 'Registration deadline passed (automated check)')`
        )
        .bind(newId(), row.id, row.verification_status)
    );
  }

  await db.batch(statements);
  return rows.length;
}

export async function runDiscoveryCycle(db: D1Database): Promise<DiscoveryRunSummary> {
  const startedAt = new Date().toISOString();

  // Ensure default sources exist if table is empty
  const totalSources = await db
    .prepare("SELECT COUNT(*) AS total FROM discovery_sources")
    .first<{ total: number }>();

  if ((totalSources?.total ?? 0) === 0) {
    await seedDefaultSources(db);
  }

  const [enabledRows, prefs, regionsMap] = await Promise.all([
    db
      .prepare("SELECT * FROM discovery_sources WHERE enabled = 1 ORDER BY created_at ASC")
      .all<DiscoverySource>(),
    getUserPreferences(db),
    getOpportunityRegionsMap(db)
  ]);

  const sources = enabledRows.results ?? [];
  const sourceSummaries: SourceRunSummary[] = [];

  let totalFetched = 0;
  let totalCreated = 0;
  let totalUpdated = 0;
  let totalExcluded = 0;

  for (const source of sources) {
    const summary: SourceRunSummary = {
      sourceId: source.id,
      sourceName: source.name,
      sourceType: source.source_type,
      status: "ok",
      fetched: 0,
      created: 0,
      updated: 0,
      excluded: 0
    };

    try {
      const candidates = await fetchCandidatesForSource(source);
      summary.fetched = candidates.length;
      totalFetched += candidates.length;

      for (const candidate of candidates) {
        const matchedSkills = detectMatchedSkills(
          `${candidate.title} ${candidate.description ?? ""} ${candidate.category}`
        );
        const skillAlignment = matchedSkills.length > 0 ? matchedSkills.join(", ") : null;

        const existing = await db
          .prepare("SELECT * FROM opportunities WHERE official_url = ? LIMIT 1")
          .bind(candidate.officialUrl)
          .first<Opportunity>();

        if (existing) {
          const [organiser, evidenceRows] = await Promise.all([
            existing.organiser_id
              ? db
                  .prepare("SELECT * FROM organisers WHERE id = ?")
                  .bind(existing.organiser_id)
                  .first<Organiser>()
              : Promise.resolve(null),
            db
              .prepare("SELECT * FROM evidence WHERE opportunity_id = ? ORDER BY checked_at DESC")
              .bind(existing.id)
              .all<Evidence>()
          ]);

          const verification = evaluateOpportunityVerification(
            {
              ...existing,
              title: candidate.title || existing.title,
              description: candidate.description ?? existing.description,
              registration_deadline:
                candidate.registrationDeadline ?? existing.registration_deadline
            },
            organiser,
            evidenceRows.results ?? [],
            Date.now(),
            {
              targetCountries: prefs.targetCountries,
              regionMeta: regionsMap.get(existing.id) ?? null
            }
          );

          const nextStatus = verification.recommendedStatus;

          const statusChanged = nextStatus !== existing.verification_status;
          const statements: D1PreparedStatement[] = [
            db
              .prepare(
                `UPDATE opportunities
                 SET title = ?,
                     description = COALESCE(?, description),
                     prize_pool_amount = COALESCE(?, prize_pool_amount),
                     prize_currency = COALESCE(?, prize_currency),
                     registration_deadline = COALESCE(?, registration_deadline),
                     skill_alignment = COALESCE(?, skill_alignment),
                     verification_status = ?,
                     exclusion_reason = ?,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = ?`
              )
              .bind(
                candidate.title,
                candidate.description,
                candidate.prizePoolAmount,
                candidate.prizeCurrency,
                candidate.registrationDeadline,
                skillAlignment,
                nextStatus,
                verification.exclusionReasons.length > 0
                  ? verification.exclusionReasons.join("; ")
                  : existing.exclusion_reason,
                existing.id
              )
          ];

          if (statusChanged) {
            statements.push(
              db
                .prepare(
                  `INSERT INTO opportunity_history (id, opportunity_id, previous_status, new_status, change_reason)
                   VALUES (?, ?, ?, ?, ?)`
                )
                .bind(
                  newId(),
                  existing.id,
                  existing.verification_status,
                  nextStatus,
                  `Status updated during discovery refresh from ${source.name}`
                )
            );
          }

          await db.batch(statements);
          summary.updated++;
          totalUpdated++;
          if (nextStatus === "excluded") {
            summary.excluded++;
            totalExcluded++;
          }
          continue;
        }

        const organiserId = await findOrCreateOrganiser(
          db,
          candidate.organiserName,
          candidate.organiserUrl
        );

        const verification = evaluateOpportunityVerification(
          {
            title: candidate.title,
            description: candidate.description,
            rules_url: candidate.rulesUrl,
            entry_cost_amount: null,
            additional_wagering_required: null,
            philippines_eligibility: "unknown",
            remote_status: candidate.remoteStatus,
            all_stages_remote_verified: 0,
            remote_payout_verified: 0,
            registration_deadline: candidate.registrationDeadline,
            withdrawal_conditions: null,
            payment_method: null
          },
          null,
          [],
          Date.now(),
          { targetCountries: prefs.targetCountries }
        );

        const oppId = newId();
        const exclusionReason =
          verification.exclusionReasons.length > 0
            ? verification.exclusionReasons.join("; ")
            : null;

        await db.batch([
          db
            .prepare(
              `INSERT INTO opportunities (
                id, title, organiser_id, category, official_url, rules_url, description,
                prize_pool_amount, prize_currency, reward_type, entry_cost_amount,
                entry_cost_currency, additional_wagering_required, philippines_eligibility,
                remote_status, all_stages_remote_verified, remote_payout_verified,
                registration_deadline, verification_status, exclusion_reason, skill_alignment
              ) VALUES (
                ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'PHP', NULL, ?, ?, 0, 0, ?, ?, ?, ?
              )`
            )
            .bind(
              oppId,
              candidate.title,
              organiserId,
              candidate.category,
              candidate.officialUrl,
              candidate.rulesUrl,
              candidate.description,
              candidate.prizePoolAmount,
              candidate.prizeCurrency,
              candidate.rewardType,
              verification.philippinesEligibility,
              verification.remoteStatus,
              candidate.registrationDeadline,
              verification.recommendedStatus,
              exclusionReason,
              skillAlignment
            ),
          db
            .prepare(
              `INSERT INTO evidence (id, opportunity_id, source_url, source_type, claim, evidence_text, confidence)
               VALUES (?, ?, ?, ?, ?, ?, 'low')`
            )
            .bind(
              newId(),
              oppId,
              source.source_url,
              source.source_type,
              candidate.evidenceClaim,
              candidate.evidenceText
            ),
          db
            .prepare(
              `INSERT INTO opportunity_history (id, opportunity_id, previous_status, new_status, change_reason)
               VALUES (?, ?, NULL, ?, ?)`
            )
            .bind(
              newId(),
              oppId,
              verification.recommendedStatus,
              `Discovered from ${source.name}`
            )
        ]);

        summary.created++;
        totalCreated++;
        if (verification.recommendedStatus === "excluded") {
          summary.excluded++;
          totalExcluded++;
        }
      }

      await db
        .prepare(
          `UPDATE discovery_sources
           SET last_checked_at = CURRENT_TIMESTAMP, last_status = ?
           WHERE id = ?`
        )
        .bind(
          `ok: ${summary.fetched} fetched (${summary.created} new, ${summary.updated} updated)`,
          source.id
        )
        .run();
    } catch (err) {
      summary.status = "error";
      summary.error = err instanceof Error ? err.message : "Discovery fetch failed";
      await db
        .prepare(
          `UPDATE discovery_sources
           SET last_checked_at = CURRENT_TIMESTAMP, last_status = ?
           WHERE id = ?`
        )
        .bind(`error: ${summary.error.slice(0, 180)}`, source.id)
        .run();
    }

    sourceSummaries.push(summary);
  }

  const expiredFlagged = await expirePastDeadlineOpportunities(db);

  return {
    startedAt,
    completedAt: new Date().toISOString(),
    sourcesChecked: sources.length,
    totalFetched,
    totalCreated,
    totalUpdated,
    totalExcluded,
    expiredFlagged,
    sources: sourceSummaries
  };
}
