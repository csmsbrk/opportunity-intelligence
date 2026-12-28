import {
  DEFAULT_TARGET_COUNTRIES,
  normalizeCountryList,
  SUPPORTED_REGIONS
} from "../../shared/regions";
import { HttpError, json, optionalNumber, optionalString, parseJsonBody } from "../http";

export interface UserPreferences {
  targetCountries: string[];
  currency: string;
  maxEntryBudget: number;
}

export interface OpportunityRegionMeta {
  opportunity_id: string;
  region_scope: "global" | "allowlist" | "restricted" | "unknown";
  eligible_countries: string[];
  excluded_countries: string[];
}

export async function ensureRegionTables(db: D1Database): Promise<void> {
  await db.batch([
    db.prepare(
      `CREATE TABLE IF NOT EXISTS user_preferences (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS opportunity_regions (
        opportunity_id TEXT PRIMARY KEY REFERENCES opportunities(id) ON DELETE CASCADE,
        region_scope TEXT NOT NULL DEFAULT 'unknown'
          CHECK (region_scope IN ('global', 'allowlist', 'restricted', 'unknown')),
        eligible_countries TEXT NOT NULL DEFAULT '[]',
        excluded_countries TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`
    )
  ]);
}

export async function getUserPreferences(db: D1Database): Promise<UserPreferences> {
  await ensureRegionTables(db);
  const rows = await db
    .prepare("SELECT key, value FROM user_preferences")
    .all<{ key: string; value: string }>();

  const map = new Map((rows.results ?? []).map((r) => [r.key, r.value]));

  let targetCountries = [...DEFAULT_TARGET_COUNTRIES];
  const rawCountries = map.get("target_countries");
  if (rawCountries) {
    try {
      const parsed = JSON.parse(rawCountries) as unknown;
      if (Array.isArray(parsed)) {
        targetCountries = normalizeCountryList(
          parsed.filter((v): v is string => typeof v === "string")
        );
      }
    } catch {
      targetCountries = [...DEFAULT_TARGET_COUNTRIES];
    }
  }

  const currency = map.get("currency") ?? "PHP";
  const parsedBudget = Number(map.get("max_entry_budget") ?? "0");
  const maxEntryBudget = Number.isFinite(parsedBudget) && parsedBudget >= 0 ? parsedBudget : 0;

  return {
    targetCountries,
    currency,
    maxEntryBudget
  };
}

export async function saveUserPreferences(
  db: D1Database,
  updates: Partial<UserPreferences>
): Promise<UserPreferences> {
  await ensureRegionTables(db);
  const current = await getUserPreferences(db);
  const next: UserPreferences = {
    targetCountries: updates.targetCountries
      ? normalizeCountryList(updates.targetCountries)
      : current.targetCountries,
    currency: updates.currency ?? current.currency,
    maxEntryBudget:
      updates.maxEntryBudget !== undefined ? updates.maxEntryBudget : current.maxEntryBudget
  };

  await db.batch([
    db
      .prepare(
        `INSERT INTO user_preferences (key, value, updated_at)
         VALUES ('target_countries', ?, CURRENT_TIMESTAMP)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`
      )
      .bind(JSON.stringify(next.targetCountries)),
    db
      .prepare(
        `INSERT INTO user_preferences (key, value, updated_at)
         VALUES ('currency', ?, CURRENT_TIMESTAMP)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`
      )
      .bind(next.currency),
    db
      .prepare(
        `INSERT INTO user_preferences (key, value, updated_at)
         VALUES ('max_entry_budget', ?, CURRENT_TIMESTAMP)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`
      )
      .bind(String(next.maxEntryBudget))
  ]);

  return next;
}

export async function upsertOpportunityRegions(
  db: D1Database,
  meta: OpportunityRegionMeta
): Promise<void> {
  await ensureRegionTables(db);
  await db
    .prepare(
      `INSERT INTO opportunity_regions (opportunity_id, region_scope, eligible_countries, excluded_countries, updated_at)
       VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(opportunity_id) DO UPDATE SET
         region_scope = excluded.region_scope,
         eligible_countries = excluded.eligible_countries,
         excluded_countries = excluded.excluded_countries,
         updated_at = CURRENT_TIMESTAMP`
    )
    .bind(
      meta.opportunity_id,
      meta.region_scope,
      JSON.stringify(meta.eligible_countries),
      JSON.stringify(meta.excluded_countries)
    )
    .run();
}

export async function getOpportunityRegionsMap(
  db: D1Database
): Promise<Map<string, OpportunityRegionMeta>> {
  await ensureRegionTables(db);
  const rows = await db
    .prepare(
      "SELECT opportunity_id, region_scope, eligible_countries, excluded_countries FROM opportunity_regions"
    )
    .all<{
      opportunity_id: string;
      region_scope: OpportunityRegionMeta["region_scope"];
      eligible_countries: string;
      excluded_countries: string;
    }>();

  const map = new Map<string, OpportunityRegionMeta>();
  for (const row of rows.results ?? []) {
    const parseArr = (raw: string): string[] => {
      try {
        const parsed = JSON.parse(raw) as unknown;
        return Array.isArray(parsed)
          ? parsed.filter((v): v is string => typeof v === "string")
          : [];
      } catch {
        return [];
      }
    };
    map.set(row.opportunity_id, {
      opportunity_id: row.opportunity_id,
      region_scope: row.region_scope,
      eligible_countries: parseArr(row.eligible_countries),
      excluded_countries: parseArr(row.excluded_countries)
    });
  }
  return map;
}

export function parseCountriesQueryParam(
  url: URL,
  fallbackCountries: string[]
): string[] {
  const raw = url.searchParams.get("countries");
  if (!raw || raw.trim().length === 0) return fallbackCountries;
  return normalizeCountryList(raw.split(","));
}

export async function handlePreferences(
  request: Request,
  db: D1Database
): Promise<Response> {
  if (request.method === "GET") {
    const preferences = await getUserPreferences(db);
    return json({
      preferences,
      supportedRegions: SUPPORTED_REGIONS
    });
  }

  if (request.method === "PUT" || request.method === "PATCH") {
    const body = await parseJsonBody(request);
    let targetCountries: string[] | undefined;

    if ("targetCountries" in body) {
      if (
        !Array.isArray(body.targetCountries) ||
        body.targetCountries.length === 0 ||
        !body.targetCountries.every((v) => typeof v === "string")
      ) {
        throw new HttpError(
          400,
          "Field 'targetCountries' must be a non-empty array of country codes or names"
        );
      }
      targetCountries = normalizeCountryList(body.targetCountries);
    }

    const currency = optionalString(body, "currency", 12) ?? undefined;
    const maxEntryBudget = optionalNumber(body, "maxEntryBudget", { min: 0 }) ?? undefined;

    const preferences = await saveUserPreferences(db, {
      targetCountries,
      currency,
      maxEntryBudget
    });

    return json({
      preferences,
      supportedRegions: SUPPORTED_REGIONS
    });
  }

  throw new HttpError(405, "Method not allowed");
}
