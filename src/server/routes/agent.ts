import { normalizeCountryList } from "../../shared/regions";
import { generateAgentBriefing, researchOpportunityWithAgent } from "../engine/ai-agent";
import { runDiscoveryCycle } from "../engine/discovery";
import {
  HttpError,
  json,
  optionalNumber,
  optionalString,
  parseJsonBody
} from "../http";
import { assertSafeExternalUrl } from "../safe-fetch";
import { getUserPreferences, parseCountriesQueryParam } from "./preferences";

export async function handleAgentResearch(
  request: Request,
  db: D1Database,
  ai: Ai | undefined
): Promise<Response> {
  if (request.method !== "POST") {
    throw new HttpError(405, "Method not allowed");
  }

  const body = await parseJsonBody(request);
  const opportunityId = optionalString(body, "opportunityId", 128) ?? undefined;
  const rawUrl = optionalString(body, "url", 2048) ?? undefined;
  const url = rawUrl ? assertSafeExternalUrl(rawUrl, { fieldName: "url" }).toString() : undefined;

  let countries: string[] | undefined;
  if (Array.isArray(body.countries) && body.countries.every((v) => typeof v === "string")) {
    countries = normalizeCountryList(body.countries);
  }

  if (!opportunityId && !url) {
    throw new HttpError(400, "Provide either 'url' or 'opportunityId'");
  }

  try {
    const result = await researchOpportunityWithAgent(db, ai, {
      opportunityId,
      url,
      countries
    });
    return json({ research: result });
  } catch (err) {
    if (err instanceof HttpError) {
      throw err;
    }
    const message = err instanceof Error ? err.message : "";
    if (message.includes("not found")) {
      throw new HttpError(404, "Opportunity not found");
    }
    console.error("Agent research failed:", err);
    throw new HttpError(500, "Agent research failed");
  }
}

export async function handleAgentBriefing(
  request: Request,
  db: D1Database,
  ai: Ai | undefined,
  url: URL
): Promise<Response> {
  const prefs = await getUserPreferences(db);

  if (request.method === "GET") {
    const rawLimit = url.searchParams.get("limit");
    const limit = rawLimit ? Number(rawLimit) : 10;
    const countries = parseCountriesQueryParam(url, prefs.targetCountries);
    const briefing = await generateAgentBriefing(db, ai, {
      maxAnalyze: 0,
      limit: Number.isFinite(limit) ? limit : 10,
      countries
    });
    return json({ briefing });
  }

  if (request.method === "POST") {
    let runDiscovery = false;
    let maxAnalyze = 3;
    let limit = 10;
    let countries = parseCountriesQueryParam(url, prefs.targetCountries);

    const contentType = request.headers.get("content-type") ?? "";
    if (contentType.toLowerCase().includes("application/json")) {
      const body = await parseJsonBody(request);
      runDiscovery = Boolean(body.runDiscovery);
      maxAnalyze = optionalNumber(body, "maxAnalyze", { min: 0 }) ?? 3;
      limit = optionalNumber(body, "limit", { min: 1 }) ?? 10;
      if (Array.isArray(body.countries) && body.countries.every((v) => typeof v === "string")) {
        countries = normalizeCountryList(body.countries);
      }
    }

    const discovery = runDiscovery ? await runDiscoveryCycle(db) : null;
    const briefing = await generateAgentBriefing(db, ai, {
      maxAnalyze,
      limit,
      countries
    });

    return json({
      discovery,
      briefing
    });
  }

  throw new HttpError(405, "Method not allowed");
}
