import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Evidence, Opportunity, Organiser } from "../src/shared/types";
import worker, { type Env } from "../src/worker";

interface MockStore {
  organisers: Map<string, Organiser>;
  opportunities: Map<string, Opportunity>;
  evidence: Map<string, Evidence>;
  history: Array<{
    id: string;
    opportunity_id: string;
    previous_status: string | null;
    new_status: string;
    change_reason: string | null;
  }>;
  preferences: Map<string, string>;
}

function makeBaseOpportunity(overrides?: Partial<Opportunity>): Opportunity {
  return {
    id: "opp-1",
    title: "Global Online AI Hackathon",
    organiser_id: "org-1",
    category: "hackathon",
    official_url: "https://example.org/hackathon",
    registration_url: null,
    rules_url: "https://example.org/hackathon/rules",
    description: "Build an AI agent remotely.",
    prize_pool_amount: 10000,
    prize_currency: "USD",
    first_prize_amount: 5000,
    reward_type: "cash",
    entry_cost_amount: 0,
    entry_cost_currency: "PHP",
    additional_wagering_required: 0,
    philippines_eligibility: "confirmed",
    remote_status: "fully_remote",
    all_stages_remote_verified: 1,
    remote_payout_verified: 1,
    payment_method: "Wise",
    withdrawal_conditions: null,
    registration_deadline: "2030-01-01T00:00:00.000Z",
    event_start: null,
    event_end: null,
    verification_status: "confirmed",
    exclusion_reason: null,
    skill_alignment: "AI & Agents",
    estimated_hours: 20,
    last_verified_at: null,
    created_at: "2026-12-27T00:00:00.000Z",
    updated_at: "2026-12-27T00:00:00.000Z",
    ...overrides
  };
}

function createStatefulMockEnv(seed?: {
  organisers?: Organiser[];
  opportunities?: Opportunity[];
  evidence?: Evidence[];
}): { env: Env; store: MockStore } {
  const store: MockStore = {
    organisers: new Map((seed?.organisers ?? []).map((o) => [o.id, { ...o }])),
    opportunities: new Map((seed?.opportunities ?? []).map((o) => [o.id, { ...o }])),
    evidence: new Map((seed?.evidence ?? []).map((e) => [e.id, { ...e }])),
    history: [],
    preferences: new Map([["target_countries", JSON.stringify(["PH"])]])
  };

  const makeStmt = (sql: string, boundArgs: unknown[] = []) => {
    const stmt = {
      sql,
      boundArgs,
      bind: (...args: unknown[]) => makeStmt(sql, args),
      all: async () => {
        if (sql.includes("FROM user_preferences")) {
          return {
            results: Array.from(store.preferences.entries()).map(([key, value]) => ({
              key,
              value
            }))
          };
        }
        if (sql.includes("FROM opportunity_regions")) {
          return { results: [] };
        }
        if (sql.includes("FROM evidence WHERE opportunity_id = ?")) {
          const oppId = String(boundArgs[0]);
          return {
            results: Array.from(store.evidence.values()).filter((e) => e.opportunity_id === oppId)
          };
        }
        if (
          sql.includes("FROM opportunities") &&
          sql.includes("WHERE organiser_id = ?") &&
          sql.includes("NOT IN ('excluded', 'expired')")
        ) {
          const orgId = String(boundArgs[0]);
          return {
            results: Array.from(store.opportunities.values())
              .filter(
                (o) =>
                  o.organiser_id === orgId &&
                  o.verification_status !== "excluded" &&
                  o.verification_status !== "expired"
              )
              .map((o) => ({ id: o.id, verification_status: o.verification_status }))
          };
        }
        return { results: [] };
      },
      first: async () => {
        if (sql.includes("FROM organisers WHERE id = ?")) {
          return store.organisers.get(String(boundArgs[0])) ?? null;
        }
        if (sql.includes("FROM opportunities WHERE id = ?")) {
          return store.opportunities.get(String(boundArgs[0])) ?? null;
        }
        if (sql.includes("FROM evidence WHERE id = ?")) {
          return store.evidence.get(String(boundArgs[0])) ?? null;
        }
        return null;
      },
      run: async () => {
        if (sql.startsWith("INSERT INTO opportunities")) {
          const opp = makeBaseOpportunity({
            id: String(boundArgs[0]),
            title: String(boundArgs[1]),
            organiser_id: (boundArgs[2] as string | null) ?? null,
            category: String(boundArgs[3]),
            official_url: String(boundArgs[4]),
            rules_url: (boundArgs[6] as string | null) ?? null,
            description: (boundArgs[7] as string | null) ?? null,
            verification_status: String(boundArgs[24]) as Opportunity["verification_status"]
          });
          store.opportunities.set(opp.id, opp);
        } else if (sql.startsWith("INSERT INTO evidence")) {
          const ev: Evidence = {
            id: String(boundArgs[0]),
            opportunity_id: String(boundArgs[1]),
            source_url: String(boundArgs[2]),
            source_type: String(boundArgs[3]),
            claim: String(boundArgs[4]),
            evidence_text: (boundArgs[5] as string | null) ?? null,
            confidence: String(boundArgs[6]) as Evidence["confidence"],
            checked_at: "2026-12-27T00:00:00.000Z"
          };
          store.evidence.set(ev.id, ev);
        } else if (sql.startsWith("DELETE FROM evidence WHERE id = ?")) {
          store.evidence.delete(String(boundArgs[0]));
        } else if (sql.startsWith("INSERT INTO opportunity_history")) {
          store.history.push({
            id: String(boundArgs[0]),
            opportunity_id: String(boundArgs[1]),
            previous_status: sql.includes("NULL")
              ? null
              : sql.includes("'confirmed'")
                ? "confirmed"
                : String(boundArgs[2]),
            new_status: sql.includes("'excluded'")
              ? "excluded"
              : sql.includes("'confirmed'")
                ? String(boundArgs[2])
                : sql.includes("NULL")
                  ? String(boundArgs[2])
                  : String(boundArgs[3]),
            change_reason: String(boundArgs[boundArgs.length - 1] ?? "")
          });
        } else if (sql.startsWith("UPDATE opportunities")) {
          const oppId = String(boundArgs[boundArgs.length - 1]);
          const existing = store.opportunities.get(oppId);
          if (existing) {
            if (sql.includes("SET verification_status = 'excluded'")) {
              existing.verification_status = "excluded";
              existing.exclusion_reason = "Organiser is marked as excluded";
            } else if (sql.includes("SET verification_status = ?,")) {
              existing.verification_status = String(boundArgs[0]) as Opportunity["verification_status"];
              if (sql.includes("exclusion_reason = ?")) {
                existing.exclusion_reason = (boundArgs[1] as string | null) ?? null;
              }
            } else if (sql.includes("verification_status = ?")) {
              const setClause = sql.slice(sql.indexOf("SET ") + 4, sql.indexOf(" WHERE "));
              const cols = setClause
                .split(",")
                .map((s) => s.trim())
                .filter((s) => s.includes("= ?"))
                .map((s) => s.split("=")[0].trim());
              cols.forEach((col, idx) => {
                (existing as unknown as Record<string, unknown>)[col] = boundArgs[idx];
              });
            }
          }
        } else if (sql.startsWith("UPDATE organisers")) {
          const orgId = String(boundArgs[boundArgs.length - 1]);
          const existing = store.organisers.get(orgId);
          if (existing && sql.includes("legitimacy_status = ?")) {
            existing.legitimacy_status = String(boundArgs[0]) as Organiser["legitimacy_status"];
          }
        }
        return { success: true };
      }
    };
    return stmt;
  };

  const db = {
    prepare: (sql: string) => makeStmt(sql),
    batch: async (stmts: Array<{ run: () => Promise<unknown> }>) => {
      const out = [];
      for (const s of stmts) {
        out.push(await s.run());
      }
      return out;
    }
  } as unknown as D1Database;

  const env: Env = {
    DB: db,
    ASSETS: { fetch: async () => new Response("ok") } as unknown as Fetcher,
    API_AUTH_TOKEN: "test-token"
  };

  return { env, store };
}

function authReq(path: string, method: string, body?: unknown): Request {
  return new Request(`https://opportunity-intelligence.ptechnology.workers.dev${path}`, {
    method,
    headers: {
      Authorization: "Bearer test-token",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {})
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
}

describe("P0-3 consistent verification gates across API workflows", () => {
  const confirmedOrg: Organiser = {
    id: "org-1",
    name: "Legit Org",
    website_url: "https://example.org",
    legitimacy_status: "confirmed",
    notes: null,
    created_at: "2026-12-27T00:00:00.000Z",
    updated_at: "2026-12-27T00:00:00.000Z"
  };

  const excludedOrg: Organiser = {
    id: "org-bad",
    name: "Excluded Org",
    website_url: "https://bad.example.org",
    legitimacy_status: "excluded",
    notes: "Known scam",
    created_at: "2026-12-27T00:00:00.000Z",
    updated_at: "2026-12-27T00:00:00.000Z"
  };

  it("POST /api/opportunities enforces all verification gates before allowing confirmed", async () => {
    const { env } = createStatefulMockEnv({ organisers: [confirmedOrg, excludedOrg] });

    const validPayload = {
      title: "Global Online AI Hackathon",
      organiser_id: "org-1",
      category: "hackathon",
      official_url: "https://example.org/hack",
      rules_url: "https://example.org/hack/rules",
      entry_cost_amount: 0,
      additional_wagering_required: 0,
      philippines_eligibility: "confirmed",
      remote_status: "fully_remote",
      all_stages_remote_verified: 1,
      remote_payout_verified: 1,
      registration_deadline: "2030-01-01T00:00:00.000Z",
      verification_status: "confirmed"
    };

    // Missing remote_payout_verified -> 422
    const resNoPayout = await worker.fetch(
      authReq("/api/opportunities", "POST", { ...validPayload, remote_payout_verified: 0 }),
      env
    );
    assert.equal(resNoPayout.status, 422);

    // Missing rules_url (and no evidence) -> 422
    const resNoRules = await worker.fetch(
      authReq("/api/opportunities", "POST", { ...validPayload, rules_url: null }),
      env
    );
    assert.equal(resNoRules.status, 422);

    // Past deadline -> 422
    const resExpired = await worker.fetch(
      authReq("/api/opportunities", "POST", {
        ...validPayload,
        registration_deadline: "2020-01-01T00:00:00.000Z"
      }),
      env
    );
    assert.equal(resExpired.status, 422);

    // Excluded organiser -> 422
    const resExcludedOrg = await worker.fetch(
      authReq("/api/opportunities", "POST", { ...validPayload, organiser_id: "org-bad" }),
      env
    );
    assert.equal(resExcludedOrg.status, 422);

    // Description mentions wagering -> 422 even for conditional
    const resWageringText = await worker.fetch(
      authReq("/api/opportunities", "POST", {
        ...validPayload,
        description: "Minimum deposit of $50 required to enter",
        verification_status: "conditional"
      }),
      env
    );
    assert.equal(resWageringText.status, 422);

    // All gates satisfied -> 201
    const resOk = await worker.fetch(authReq("/api/opportunities", "POST", validPayload), env);
    assert.equal(resOk.status, 201);
  });

  it("PATCH /api/opportunities/:id blocks invalidating a confirmed opportunity without downgrading status", async () => {
    const confirmedOpp = makeBaseOpportunity();
    const { env } = createStatefulMockEnv({
      organisers: [confirmedOrg],
      opportunities: [confirmedOpp]
    });

    // Clearing remote_payout_verified while staying confirmed -> 422
    const resBadPayout = await worker.fetch(
      authReq("/api/opportunities/opp-1", "PATCH", { remote_payout_verified: 0 }),
      env
    );
    assert.equal(resBadPayout.status, 422);

    // Clearing rules_url when no evidence exists -> 422
    const resNoRules = await worker.fetch(
      authReq("/api/opportunities/opp-1", "PATCH", { rules_url: null }),
      env
    );
    assert.equal(resNoRules.status, 422);

    // Setting past deadline while staying confirmed -> 422
    const resPastDeadline = await worker.fetch(
      authReq("/api/opportunities/opp-1", "PATCH", {
        registration_deadline: "2020-01-01T00:00:00.000Z"
      }),
      env
    );
    assert.equal(resPastDeadline.status, 422);

    // Clearing remote_payout_verified AND downgrading to conditional -> 200
    const resDowngrade = await worker.fetch(
      authReq("/api/opportunities/opp-1", "PATCH", {
        remote_payout_verified: 0,
        verification_status: "conditional"
      }),
      env
    );
    assert.equal(resDowngrade.status, 200);
  });

  it("DELETE /api/evidence/:id downgrades a confirmed opportunity when its last evidence is removed", async () => {
    const oppNoRulesUrl = makeBaseOpportunity({ rules_url: null });
    const onlyEvidence: Evidence = {
      id: "ev-1",
      opportunity_id: "opp-1",
      source_url: "https://example.org/rules",
      source_type: "official_rules",
      claim: "Verified remote and PH eligible",
      evidence_text: null,
      confidence: "high",
      checked_at: "2026-12-27T00:00:00.000Z"
    };

    const { env, store } = createStatefulMockEnv({
      organisers: [confirmedOrg],
      opportunities: [oppNoRulesUrl],
      evidence: [onlyEvidence]
    });

    const res = await worker.fetch(authReq("/api/evidence/ev-1", "DELETE"), env);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      deleted: boolean;
      opportunityDowngraded?: boolean;
      newStatus?: string;
    };
    assert.equal(body.deleted, true);
    assert.equal(body.opportunityDowngraded, true);
    assert.equal(body.newStatus, "conditional");
    assert.equal(store.opportunities.get("opp-1")?.verification_status, "conditional");
    assert.equal(store.history.length, 1);
  });

  it("POST /api/opportunities/:id/evidence downgrades confirmed opportunity when adverse evidence fails a hard gate", async () => {
    const confirmedOpp = makeBaseOpportunity();
    const { env, store } = createStatefulMockEnv({
      organisers: [confirmedOrg],
      opportunities: [confirmedOpp]
    });

    const res = await worker.fetch(
      authReq("/api/opportunities/opp-1/evidence", "POST", {
        source_url: "https://example.org/rules",
        source_type: "official_rules",
        claim: "Finals require travel",
        evidence_text: "Finalists must attend in person in San Francisco.",
        confidence: "high"
      }),
      env
    );

    assert.equal(res.status, 201);
    const body = (await res.json()) as { opportunityDowngraded?: boolean; newStatus?: string };
    assert.equal(body.opportunityDowngraded, true);
    assert.equal(body.newStatus, "excluded");
    assert.equal(store.opportunities.get("opp-1")?.verification_status, "excluded");
    assert.equal(store.history.length, 1);
  });

  it("PATCH /api/organisers/:id downgrades linked confirmed opportunities when organiser is excluded", async () => {
    const confirmedOpp = makeBaseOpportunity();
    const { env, store } = createStatefulMockEnv({
      organisers: [confirmedOrg],
      opportunities: [confirmedOpp]
    });

    const res = await worker.fetch(
      authReq("/api/organisers/org-1", "PATCH", { legitimacy_status: "excluded" }),
      env
    );
    assert.equal(res.status, 200);
    assert.equal(store.opportunities.get("opp-1")?.verification_status, "excluded");
    assert.equal(store.history.length, 1);
  });
});
