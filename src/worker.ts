interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" }
  });

const EXPECTED_TABLES = [
  "organisers",
  "opportunities",
  "evidence",
  "discovery_sources",
  "opportunity_history"
] as const;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      const databaseConfigured = Boolean(env.DB);
      if (!databaseConfigured) {
        return json(
          {
            status: "degraded",
            service: "opportunity-intelligence",
            databaseConfigured: false,
            databaseReachable: false,
            schemaReady: false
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
            missingTables,
            counts
          },
          schemaReady ? 200 : 503
        );
      } catch (err) {
        return json(
          {
            status: "degraded",
            service: "opportunity-intelligence",
            databaseConfigured: true,
            databaseReachable: false,
            schemaReady: false,
            error: err instanceof Error ? err.message : "Database check failed"
          },
          503
        );
      }
    }

    if (url.pathname.startsWith("/api/")) {
      return json({ error: "Not found" }, 404);
    }

    return env.ASSETS.fetch(request);
  },

  async scheduled(_event: ScheduledController, _env: Env, _ctx: ExecutionContext) {
    // Discovery jobs will be added after the source and verification model is implemented.
  }
};
