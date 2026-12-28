import { authenticateRequest, type AuthEnv } from "./server/auth";
import { generateAgentBriefing } from "./server/engine/ai-agent";
import { runDiscoveryCycle } from "./server/engine/discovery";
import { errorResponse, HttpError, json } from "./server/http";
import { handleAgentBriefing, handleAgentResearch } from "./server/routes/agent";
import { handleRunDiscovery, handleSeedSources } from "./server/routes/discovery";
import {
  handleEvidenceItem,
  handleGlobalHistory,
  handleOpportunitiesCollection,
  handleOpportunityEvidence,
  handleOpportunityHistory,
  handleOpportunityItem,
  handleOpportunityVerify
} from "./server/routes/opportunities";
import { handleOrganiserItem, handleOrganisersCollection } from "./server/routes/organisers";
import { handlePreferences } from "./server/routes/preferences";
import { handleSourceItem, handleSourcesCollection } from "./server/routes/sources";
import { handleStats } from "./server/routes/stats";

export interface Env extends AuthEnv {
  DB: D1Database;
  ASSETS: Fetcher;
  AI?: Ai;
}

const EXPECTED_TABLES = [
  "organisers",
  "opportunities",
  "evidence",
  "discovery_sources",
  "opportunity_history"
] as const;

function handlePublicHealth(): Response {
  return json({
    status: "ok",
    service: "opportunity-intelligence"
  });
}

async function handleDiagnostics(env: Env): Promise<Response> {
  const databaseConfigured = Boolean(env.DB);
  if (!databaseConfigured) {
    return json(
      {
        status: "degraded",
        service: "opportunity-intelligence",
        databaseConfigured: false,
        databaseReachable: false,
        schemaReady: false,
        aiConfigured: Boolean(env.AI)
      },
      503
    );
  }

  try {
    const tableRows = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    ).all<{ name: string }>();

    const existingTables = new Set((tableRows.results ?? []).map((row) => row.name));
    const missingTables = EXPECTED_TABLES.filter((table) => !existingTables.has(table));
    const schemaReady = missingTables.length === 0;

    let counts: Record<string, number> | undefined;
    if (schemaReady) {
      const countRow = await env.DB.prepare(
        `SELECT
          (SELECT COUNT(*) FROM organisers) AS organisers,
          (SELECT COUNT(*) FROM opportunities) AS opportunities,
          (SELECT COUNT(*) FROM evidence) AS evidence,
          (SELECT COUNT(*) FROM discovery_sources) AS discovery_sources,
          (SELECT COUNT(*) FROM opportunity_history) AS opportunity_history`
      ).first<Record<string, number>>();
      counts = countRow ?? undefined;
    }

    return json(
      {
        status: schemaReady ? "ok" : "degraded",
        service: "opportunity-intelligence",
        databaseConfigured: true,
        databaseReachable: true,
        schemaReady,
        aiConfigured: Boolean(env.AI),
        missingTables,
        counts
      },
      schemaReady ? 200 : 503
    );
  } catch (err) {
    console.error("Diagnostics database check failed:", err);
    return json(
      {
        status: "degraded",
        service: "opportunity-intelligence",
        databaseConfigured: true,
        databaseReachable: false,
        schemaReady: false,
        aiConfigured: Boolean(env.AI),
        error: "Database check failed"
      },
      503
    );
  }
}

async function routeApi(request: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname.replace(/\/+$/, "");

  // Minimal public liveness endpoint — never exposes internal diagnostics
  if (path === "/api/health") {
    if (request.method !== "GET") {
      throw new HttpError(405, "Method not allowed");
    }
    return handlePublicHealth();
  }

  // All other /api/* routes require valid Bearer token or Cloudflare Access JWT
  await authenticateRequest(request, env);

  if (path === "/api/diagnostics") {
    if (request.method !== "GET") {
      throw new HttpError(405, "Method not allowed");
    }
    return handleDiagnostics(env);
  }

  if (!env.DB) {
    throw new HttpError(503, "Database binding is not configured");
  }

  if (path === "/api/stats") {
    return handleStats(request, env.DB);
  }

  if (path === "/api/preferences") {
    return handlePreferences(request, env.DB);
  }

  if (path === "/api/history") {
    return handleGlobalHistory(request, env.DB, url);
  }

  if (path === "/api/agent/research") {
    return handleAgentResearch(request, env.DB, env.AI);
  }

  if (path === "/api/agent/briefing") {
    return handleAgentBriefing(request, env.DB, env.AI, url);
  }

  if (path === "/api/discovery/run") {
    return handleRunDiscovery(request, env.DB);
  }

  if (path === "/api/sources/seed") {
    return handleSeedSources(request, env.DB);
  }

  if (path === "/api/organisers") {
    return handleOrganisersCollection(request, env.DB, url);
  }

  const organiserMatch = path.match(/^\/api\/organisers\/([^/]+)$/);
  if (organiserMatch) {
    return handleOrganiserItem(request, env.DB, decodeURIComponent(organiserMatch[1]));
  }

  if (path === "/api/sources") {
    return handleSourcesCollection(request, env.DB, url);
  }

  const sourceMatch = path.match(/^\/api\/sources\/([^/]+)$/);
  if (sourceMatch) {
    return handleSourceItem(request, env.DB, decodeURIComponent(sourceMatch[1]));
  }

  if (path === "/api/opportunities") {
    return handleOpportunitiesCollection(request, env.DB, url);
  }

  const oppVerifyMatch = path.match(/^\/api\/opportunities\/([^/]+)\/verify$/);
  if (oppVerifyMatch) {
    return handleOpportunityVerify(request, env.DB, decodeURIComponent(oppVerifyMatch[1]));
  }

  const oppEvidenceMatch = path.match(/^\/api\/opportunities\/([^/]+)\/evidence$/);
  if (oppEvidenceMatch) {
    return handleOpportunityEvidence(request, env.DB, decodeURIComponent(oppEvidenceMatch[1]));
  }

  const oppHistoryMatch = path.match(/^\/api\/opportunities\/([^/]+)\/history$/);
  if (oppHistoryMatch) {
    return handleOpportunityHistory(request, env.DB, decodeURIComponent(oppHistoryMatch[1]));
  }

  const oppMatch = path.match(/^\/api\/opportunities\/([^/]+)$/);
  if (oppMatch) {
    return handleOpportunityItem(request, env.DB, decodeURIComponent(oppMatch[1]));
  }

  const evidenceMatch = path.match(/^\/api\/evidence\/([^/]+)$/);
  if (evidenceMatch) {
    return handleEvidenceItem(request, env.DB, decodeURIComponent(evidenceMatch[1]));
  }

  return errorResponse(404, "Not found");
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/api/")) {
      try {
        return await routeApi(request, env, url);
      } catch (err) {
        if (err instanceof HttpError) {
          const res = errorResponse(err.status, err.message, err.details);
          if (err.status === 401) {
            res.headers.set("www-authenticate", 'Bearer realm="opportunity-intelligence"');
          }
          return res;
        }
        console.error("Unhandled API error:", err);
        return errorResponse(500, "Internal server error");
      }
    }

    return env.ASSETS.fetch(request);
  },

  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext) {
    if (!env.DB) return;
    ctx.waitUntil(
      (async () => {
        await runDiscoveryCycle(env.DB);
        if (env.AI) {
          await generateAgentBriefing(env.DB, env.AI, { maxAnalyze: 3, limit: 10 });
        }
      })()
    );
  }
};
