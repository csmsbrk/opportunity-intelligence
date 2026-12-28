import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { api } from "../src/client/api";
import { clearJwksCache } from "../src/server/auth";
import worker, { type Env } from "../src/worker";

function toBase64Url(input: Uint8Array | string): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function createTestRsaJwt(teamDomain: string, aud: string) {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256"
    },
    true,
    ["sign", "verify"]
  );
  const publicJwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey & {
    kid?: string;
    alg?: string;
    use?: string;
  };
  publicJwk.kid = "integration-kid-1";
  publicJwk.alg = "RS256";
  publicJwk.use = "sig";

  const nowSec = Math.floor(Date.now() / 1000);
  const headerB64 = toBase64Url(JSON.stringify({ alg: "RS256", kid: "integration-kid-1" }));
  const payloadB64 = toBase64Url(
    JSON.stringify({
      iss: `https://${teamDomain}`,
      aud: [aud],
      exp: nowSec + 300,
      nbf: nowSec - 5,
      email: "browser-user@example.com"
    })
  );
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    pair.privateKey,
    new TextEncoder().encode(`${headerB64}.${payloadB64}`)
  );
  return {
    jwt: `${headerB64}.${payloadB64}.${toBase64Url(new Uint8Array(sig))}`,
    publicJwk
  };
}

function createMockDb(): D1Database {
  const makeStmt = (sql: string) => {
    const stmt = {
      bind: () => stmt,
      all: async () => {
        if (sql.includes("sqlite_master")) {
          return {
            results: [
              { name: "discovery_sources" },
              { name: "evidence" },
              { name: "opportunities" },
              { name: "opportunity_history" },
              { name: "organisers" }
            ]
          };
        }
        return { results: [] };
      },
      first: async () => {
        if (sql.includes("AS organisers")) {
          return {
            organisers: 2,
            opportunities: 5,
            evidence: 4,
            discovery_sources: 3,
            opportunity_history: 6
          };
        }
        if (sql.includes("AS total_opportunities")) {
          return {
            total_opportunities: 5,
            confirmed: 2,
            conditional: 3,
            unverified: 0,
            excluded: 0,
            expired: 0,
            free_to_enter: 2,
            philippines_eligible: 2,
            closing_soon: 1,
            active_sources: 3,
            total_organisers: 2,
            total_evidence: 4
          };
        }
        return { total: 0 };
      },
      run: async () => ({ success: true })
    };
    return stmt;
  };

  return {
    prepare: (sql: string) => makeStmt(sql),
    batch: async () => []
  } as unknown as D1Database;
}

function createMockEnv(overrides?: Partial<Env>): Env {
  return {
    DB: createMockDb(),
    ASSETS: {
      fetch: async () => new Response("<html>dashboard</html>", { status: 200 })
    } as unknown as Fetcher,
    API_AUTH_TOKEN: "prog-api-token-xyz",
    CF_ACCESS_TEAM_DOMAIN: "testteam.cloudflareaccess.com",
    CF_ACCESS_AUD: "test-aud-999",
    ...overrides
  };
}

const PROTECTED_ROUTES: Array<{ method: string; path: string }> = [
  { method: "GET", path: "/api/diagnostics" },
  { method: "GET", path: "/api/stats" },
  { method: "GET", path: "/api/preferences" },
  { method: "PUT", path: "/api/preferences" },
  { method: "GET", path: "/api/history" },
  { method: "GET", path: "/api/opportunities" },
  { method: "POST", path: "/api/opportunities" },
  { method: "GET", path: "/api/opportunities/test-id" },
  { method: "PATCH", path: "/api/opportunities/test-id" },
  { method: "DELETE", path: "/api/opportunities/test-id" },
  { method: "POST", path: "/api/opportunities/test-id/verify" },
  { method: "GET", path: "/api/opportunities/test-id/evidence" },
  { method: "POST", path: "/api/opportunities/test-id/evidence" },
  { method: "GET", path: "/api/opportunities/test-id/history" },
  { method: "DELETE", path: "/api/evidence/ev-id" },
  { method: "GET", path: "/api/organisers" },
  { method: "POST", path: "/api/organisers" },
  { method: "GET", path: "/api/sources" },
  { method: "POST", path: "/api/sources" },
  { method: "POST", path: "/api/sources/seed" },
  { method: "POST", path: "/api/discovery/run" },
  { method: "POST", path: "/api/agent/research" },
  { method: "GET", path: "/api/agent/briefing" },
  { method: "POST", path: "/api/agent/briefing" }
];

describe("Worker API authentication integration", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    clearJwksCache();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("keeps GET /api/health public and minimal without internal diagnostics", async () => {
    const env = createMockEnv({
      API_AUTH_TOKEN: undefined,
      CF_ACCESS_TEAM_DOMAIN: undefined,
      CF_ACCESS_AUD: undefined
    });

    const res = await worker.fetch(
      new Request("https://opportunity-intelligence.ptechnology.workers.dev/api/health"),
      env
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.deepEqual(body, {
      status: "ok",
      service: "opportunity-intelligence"
    });
    assert.equal("databaseConfigured" in body, false);
    assert.equal("databaseReachable" in body, false);
    assert.equal("schemaReady" in body, false);
    assert.equal("aiConfigured" in body, false);
    assert.equal("counts" in body, false);
  });

  it("rejects all protected routes with 401 when unauthenticated and 503 when auth is unconfigured", async () => {
    const envConfigured = createMockEnv();
    const envUnconfigured = createMockEnv({
      API_AUTH_TOKEN: undefined,
      CF_ACCESS_TEAM_DOMAIN: undefined,
      CF_ACCESS_AUD: undefined
    });

    for (const route of PROTECTED_ROUTES) {
      const req1 = new Request(`https://opportunity-intelligence.ptechnology.workers.dev${route.path}`, {
        method: route.method
      });
      const res401 = await worker.fetch(req1, envConfigured);
      assert.equal(res401.status, 401, `${route.method} ${route.path} should return 401`);
      assert.ok(res401.headers.get("www-authenticate")?.includes("Bearer"));

      const req2 = new Request(`https://opportunity-intelligence.ptechnology.workers.dev${route.path}`, {
        method: route.method
      });
      const res503 = await worker.fetch(req2, envUnconfigured);
      assert.equal(res503.status, 503, `${route.method} ${route.path} should fail closed with 503`);
    }
  });

  it("allows programmatic Bearer token access to protected routes including /api/diagnostics and /api/agent/briefing", async () => {
    const env = createMockEnv();

    const diagRes = await worker.fetch(
      new Request("https://opportunity-intelligence.ptechnology.workers.dev/api/diagnostics", {
        headers: { Authorization: "Bearer prog-api-token-xyz" }
      }),
      env
    );
    assert.equal(diagRes.status, 200);
    const diagBody = (await diagRes.json()) as Record<string, unknown>;
    assert.equal(diagBody.schemaReady, true);
    assert.equal(diagBody.databaseReachable, true);

    const briefingRes = await worker.fetch(
      new Request("https://opportunity-intelligence.ptechnology.workers.dev/api/agent/briefing", {
        headers: { Authorization: "Bearer prog-api-token-xyz" }
      }),
      env
    );
    assert.equal(briefingRes.status, 200);
  });

  it("allows browser Cloudflare Access JWT authentication independently of Bearer token", async () => {
    const teamDomain = "testteam.cloudflareaccess.com";
    const aud = "test-aud-999";
    const { jwt, publicJwk } = await createTestRsaJwt(teamDomain, aud);

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      assert.equal(url, `https://${teamDomain}/cdn-cgi/access/certs`);
      return new Response(JSON.stringify({ keys: [publicJwk] }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }) as typeof fetch;

    // Only Cloudflare Access configured (no API_AUTH_TOKEN)
    const env = createMockEnv({ API_AUTH_TOKEN: undefined });

    const statsRes = await worker.fetch(
      new Request("https://opportunity-intelligence.ptechnology.workers.dev/api/stats", {
        headers: { "Cf-Access-Jwt-Assertion": jwt }
      }),
      env
    );
    assert.equal(statsRes.status, 200);
    const statsBody = (await statsRes.json()) as { stats: { total_opportunities: number } };
    assert.equal(statsBody.stats.total_opportunities, 5);
  });

  it("protects unknown /api/* routes with 401/503 before returning 404 to authenticated callers", async () => {
    const envConfigured = createMockEnv();
    const envUnconfigured = createMockEnv({
      API_AUTH_TOKEN: undefined,
      CF_ACCESS_TEAM_DOMAIN: undefined,
      CF_ACCESS_AUD: undefined
    });

    const unknownPaths = ["/api/does-not-exist", "/api/admin/secret"];
    for (const path of unknownPaths) {
      const res401 = await worker.fetch(
        new Request(`https://opportunity-intelligence.ptechnology.workers.dev${path}`),
        envConfigured
      );
      assert.equal(res401.status, 401);

      const res503 = await worker.fetch(
        new Request(`https://opportunity-intelligence.ptechnology.workers.dev${path}`),
        envUnconfigured
      );
      assert.equal(res503.status, 503);

      const res404 = await worker.fetch(
        new Request(`https://opportunity-intelligence.ptechnology.workers.dev${path}`, {
          headers: { Authorization: "Bearer prog-api-token-xyz" }
        }),
        envConfigured
      );
      assert.equal(res404.status, 404);
    }
  });

  it("does not leak raw database or internal exception messages in API responses", async () => {
    const failingDb = {
      prepare: () => ({
        bind: () => ({
          all: async () => {
            throw new Error("SQLITE_ERROR: secret internal table column xyz");
          },
          first: async () => {
            throw new Error("SQLITE_ERROR: secret internal table column xyz");
          }
        }),
        all: async () => {
          throw new Error("SQLITE_ERROR: secret internal table column xyz");
        },
        first: async () => {
          throw new Error("SQLITE_ERROR: secret internal table column xyz");
        }
      })
    } as unknown as D1Database;

    const env = createMockEnv({ DB: failingDb });
    const origConsoleError = console.error;
    console.error = () => {};

    try {
      const diagRes = await worker.fetch(
        new Request("https://opportunity-intelligence.ptechnology.workers.dev/api/diagnostics", {
          headers: { Authorization: "Bearer prog-api-token-xyz" }
        }),
        env
      );
      assert.equal(diagRes.status, 503);
      const diagBody = (await diagRes.json()) as { error?: string };
      assert.equal(diagBody.error, "Database check failed");

      const statsRes = await worker.fetch(
        new Request("https://opportunity-intelligence.ptechnology.workers.dev/api/stats", {
          headers: { Authorization: "Bearer prog-api-token-xyz" }
        }),
        env
      );
      assert.equal(statsRes.status, 500);
      const statsBody = (await statsRes.json()) as { error?: string };
      assert.equal(statsBody.error, "Internal server error");
    } finally {
      console.error = origConsoleError;
    }
  });

  it("frontend api client rejects Cloudflare Access HTML login responses instead of treating them as success", async () => {
    globalThis.fetch = (async () =>
      new Response("<html><title>Sign in - Cloudflare Access</title></html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" }
      })) as typeof fetch;

    await assert.rejects(
      () => api.getStats(),
      (err: unknown) =>
        err instanceof Error && /Cloudflare Access|non-JSON/i.test(err.message)
    );
  });
});
