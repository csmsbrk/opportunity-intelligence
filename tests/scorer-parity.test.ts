import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import worker from "../src/worker";
import {
  loadEvidenceMapByOpportunityIds,
  scoreOpportunity,
  type EvidenceSummary
} from "../src/server/engine/scorer";
import { evaluateOpportunityVerification } from "../src/server/engine/verifier";
import type { Opportunity } from "../src/shared/types";

function makeOpp(overrides: Partial<Opportunity> = {}): Opportunity {
  return {
    id: "opp-1",
    title: "Global AI Agent Hackathon",
    organiser_id: "org-1",
    category: "ai_agent_competition",
    official_url: "https://example.org/hack",
    registration_url: null,
    rules_url: "https://example.org/hack/rules",
    description: "Build an autonomous AI agent with TypeScript and AWS.",
    prize_pool_amount: 10000,
    first_prize_amount: 5000,
    prize_currency: "USD",
    reward_type: "cash",
    entry_cost_amount: 0,
    entry_cost_currency: "USD",
    additional_wagering_required: 0,
    philippines_eligibility: "confirmed",
    remote_status: "fully_remote",
    all_stages_remote_verified: 1,
    remote_payout_verified: 1,
    payment_method: "Bank transfer",
    registration_deadline: "2099-12-31T23:59:59Z",
    submission_deadline: null,
    verification_status: "confirmed",
    exclusion_reason: null,
    skill_alignment: "AI & Agents, Cloud & AWS",
    discovered_at: "2026-12-27T00:00:00Z",
    last_verified_at: "2026-12-27T00:00:00Z",
    created_at: "2026-12-27T00:00:00Z",
    updated_at: "2026-12-27T00:00:00Z",
    ...overrides
  };
}

function createSqliteD1(sqlite: DatabaseSync): D1Database {
  const makeStatement = (sql: string, bound: unknown[] = []) => {
    const stmtObj = {
      bind: (...params: unknown[]) => makeStatement(sql, params),
      first: async <T = unknown>() => {
        const row = sqlite.prepare(sql).get(...(bound as never[])) as Record<string, unknown> | undefined;
        return (row ? { ...row } : null) as T | null;
      },
      all: async <T = unknown>() => {
        const rows = sqlite.prepare(sql).all(...(bound as never[])) as Array<Record<string, unknown>>;
        return {
          success: true,
          results: rows.map((r) => ({ ...r })) as T[]
        };
      },
      run: async () => {
        const info = sqlite.prepare(sql).run(...(bound as never[]));
        return {
          success: true,
          meta: { changes: Number(info.changes ?? 0) }
        };
      },
      _sql: sql,
      _bound: bound
    };
    return stmtObj;
  };

  return {
    prepare: (sql: string) => makeStatement(sql),
    batch: async (statements: Array<{ _sql: string; _bound: unknown[] }>) => {
      const results = [];
      for (const s of statements) {
        const info = sqlite.prepare(s._sql).run(...(s._bound as never[]));
        results.push({ success: true, meta: { changes: Number(info.changes ?? 0) } });
      }
      return results;
    },
    exec: async (sql: string) => {
      sqlite.exec(sql);
      return { count: 1, duration: 0 };
    }
  } as unknown as D1Database;
}

describe("P0-5 scoring engine evidence parity", () => {
  it("excludes opportunities in scoreOpportunity when evidence contains hard-exclusion text", () => {
    const opp = makeOpp({ verification_status: "conditional" });
    const organiser = { legitimacy_status: "confirmed" as const };
    const adverseEvidence: EvidenceSummary[] = [
      {
        claim: "Official rules attendance clause",
        evidence_text: "Finalists must attend in person at the New York venue.",
        confidence: "high"
      }
    ];
    const nowMs = Date.parse("2026-12-27T00:00:00Z");

    const verification = evaluateOpportunityVerification(opp, organiser, adverseEvidence, nowMs);
    const score = scoreOpportunity(opp, organiser, adverseEvidence, nowMs);

    assert.equal(verification.hardGatePassed, false);
    assert.equal(verification.recommendedStatus, "excluded");
    assert.equal(score.eligible, false);
    assert.equal(score.total, 0);
    assert.deepEqual(score.exclusionReasons, verification.exclusionReasons);
  });

  it("matches evaluateOpportunityVerification missingRequirements when evidence is present", () => {
    const opp = makeOpp({ verification_status: "confirmed" });
    const organiser = { legitimacy_status: "confirmed" as const };
    const positiveEvidence: EvidenceSummary[] = [
      {
        claim: "Rules verified",
        evidence_text: "Open worldwide online. No purchase necessary.",
        confidence: "high"
      }
    ];
    const nowMs = Date.parse("2026-12-27T00:00:00Z");

    const verification = evaluateOpportunityVerification(opp, organiser, positiveEvidence, nowMs);
    const score = scoreOpportunity(opp, organiser, positiveEvidence, nowMs);

    assert.equal(verification.missingRequirements.length, 0);
    assert.deepEqual(score.missingRequirements, verification.missingRequirements);
    assert.equal(score.eligible, true);
    assert.ok(score.total > 0);
  });

  it("chunks loadEvidenceMapByOpportunityIds into <=50 parameter batches", async () => {
    const batchSizes: number[] = [];
    const mockDb = {
      prepare: (_sql: string) => ({
        bind: (...args: unknown[]) => {
          batchSizes.push(args.length);
          return {
            all: async () => ({
              results: args.slice(0, 1).map((id) => ({
                opportunity_id: String(id),
                claim: `Claim for ${id}`,
                evidence_text: "Free online contest",
                confidence: "high"
              }))
            })
          };
        }
      })
    } as unknown as D1Database;

    const ids = Array.from({ length: 120 }, (_, i) => `opp-${i}`);
    // Include duplicates to verify deduplication
    const map = await loadEvidenceMapByOpportunityIds(mockDb, [...ids, "opp-0", "opp-1"]);

    assert.deepEqual(batchSizes, [50, 50, 20]);
    assert.equal(map.get("opp-0")?.length, 1);
    assert.equal(map.get("opp-50")?.length, 1);
    assert.equal(map.get("opp-100")?.length, 1);
  });

  it("produces consistent evidence-backed scores across list, detail, verify, and briefing APIs", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const sql0001 = fs.readFileSync(
      path.resolve("migrations/0001_initial_schema.sql"),
      "utf8"
    );
    const sql0002 = fs.readFileSync(
      path.resolve("migrations/0002_nullable_cost_and_wagering.sql"),
      "utf8"
    );
    sqlite.exec(sql0001);
    sqlite.exec(sql0002);

    // Seed organiser + two opportunities:
    // 1. opp-good: confirmed, clean evidence, open globally
    // 2. opp-bad-ev: conditional on columns, but evidence states in-person attendance required
    sqlite.exec(`
      INSERT INTO organisers (id, name, website_url, legitimacy_status)
      VALUES ('org-1', 'Devpost', 'https://devpost.com', 'confirmed');

      INSERT INTO opportunities (
        id, title, organiser_id, category, official_url, rules_url, description,
        prize_pool_amount, first_prize_amount, prize_currency, reward_type,
        entry_cost_amount, entry_cost_currency, additional_wagering_required,
        philippines_eligibility, remote_status, all_stages_remote_verified,
        remote_payout_verified, payment_method, registration_deadline,
        verification_status, skill_alignment
      ) VALUES (
        'opp-good', 'Global AI Agents Challenge', 'org-1', 'ai_agent_competition',
        'https://example.org/good', 'https://example.org/good/rules',
        'Build an AI agent with AWS and TypeScript.',
        10000, 5000, 'USD', 'cash',
        0, 'USD', 0,
        'confirmed', 'fully_remote', 1,
        1, 'Bank transfer', '2099-12-31T23:59:59Z',
        'confirmed', 'AI & Agents, Cloud & AWS'
      );

      INSERT INTO evidence (id, opportunity_id, source_url, source_type, claim, evidence_text, confidence)
      VALUES (
        'ev-good', 'opp-good', 'https://example.org/good/rules', 'official_rules',
        'Global free remote entry', 'Open worldwide online. No purchase necessary to enter or win.', 'high'
      );

      INSERT INTO opportunities (
        id, title, organiser_id, category, official_url, rules_url, description,
        prize_pool_amount, first_prize_amount, prize_currency, reward_type,
        entry_cost_amount, entry_cost_currency, additional_wagering_required,
        philippines_eligibility, remote_status, all_stages_remote_verified,
        remote_payout_verified, payment_method, registration_deadline,
        verification_status, skill_alignment
      ) VALUES (
        'opp-bad-ev', 'Sneaky In-Person Hack', 'org-1', 'hackathon',
        'https://example.org/bad', 'https://example.org/bad/rules',
        'AI coding challenge with cash prizes.',
        20000, 10000, 'USD', 'cash',
        0, 'USD', 0,
        'confirmed', 'fully_remote', 1,
        1, 'Bank transfer', '2099-12-31T23:59:59Z',
        'conditional', 'AI & Agents'
      );

      INSERT INTO evidence (id, opportunity_id, source_url, source_type, claim, evidence_text, confidence)
      VALUES (
        'ev-bad', 'opp-bad-ev', 'https://example.org/bad/rules', 'official_rules',
        'Attendance rule', 'All finalists must attend in person at the London venue.', 'high'
      );
    `);

    const db = createSqliteD1(sqlite);
    const env = {
      DB: db,
      API_AUTH_TOKEN: "test-secret-token"
    } as unknown as Parameters<typeof worker.fetch>[1];
    const headers = { Authorization: "Bearer test-secret-token" };

    // 1. GET /api/opportunities
    const listRes = await worker.fetch(
      new Request("https://app.example/api/opportunities?sort=score", { headers }),
      env
    );
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as {
      items: Array<{ id: string; score: ReturnType<typeof scoreOpportunity> }>;
    };
    const listGood = listBody.items.find((i) => i.id === "opp-good")!;
    const listBad = listBody.items.find((i) => i.id === "opp-bad-ev")!;

    assert.equal(listGood.score.eligible, true);
    assert.equal(listGood.score.missingRequirements.length, 0);
    assert.equal(listBad.score.eligible, false);
    assert.equal(listBad.score.total, 0);
    assert.ok(
      listBad.score.exclusionReasons.some((r) => r.toLowerCase().includes("in-person"))
    );

    // 2. GET /api/opportunities/:id (good & bad)
    const detailGoodRes = await worker.fetch(
      new Request("https://app.example/api/opportunities/opp-good", { headers }),
      env
    );
    assert.equal(detailGoodRes.status, 200);
    const detailGood = (await detailGoodRes.json()) as {
      score: ReturnType<typeof scoreOpportunity>;
    };
    assert.deepEqual(detailGood.score, listGood.score);

    const detailBadRes = await worker.fetch(
      new Request("https://app.example/api/opportunities/opp-bad-ev", { headers }),
      env
    );
    assert.equal(detailBadRes.status, 200);
    const detailBad = (await detailBadRes.json()) as {
      score: ReturnType<typeof scoreOpportunity>;
    };
    assert.deepEqual(detailBad.score, listBad.score);

    // 3. GET /api/agent/briefing
    const briefingRes = await worker.fetch(
      new Request("https://app.example/api/agent/briefing", { headers }),
      env
    );
    assert.equal(briefingRes.status, 200);
    const briefingBody = (await briefingRes.json()) as {
      briefing: {
        topOpportunities: Array<{
          id: string;
          score: number;
          missingRequirements: string[];
          eligibleForCountries: string[];
        }>;
      };
    };
    const topOpportunities = briefingBody.briefing.topOpportunities;
    assert.equal(topOpportunities.length, 1);
    assert.equal(topOpportunities[0].id, "opp-good");
    assert.equal(topOpportunities[0].score, listGood.score.total);
    assert.deepEqual(
      topOpportunities[0].missingRequirements,
      listGood.score.missingRequirements
    );
    assert.deepEqual(
      topOpportunities[0].eligibleForCountries,
      listGood.score.eligibleForCountries
    );

    // 4. POST /api/opportunities/opp-good/verify
    const verifyRes = await worker.fetch(
      new Request("https://app.example/api/opportunities/opp-good/verify", {
        method: "POST",
        headers
      }),
      env
    );
    assert.equal(verifyRes.status, 200);
    const verifyBody = (await verifyRes.json()) as {
      verification: ReturnType<typeof evaluateOpportunityVerification>;
      score: ReturnType<typeof scoreOpportunity>;
    };
    assert.deepEqual(verifyBody.score, listGood.score);
    assert.deepEqual(
      verifyBody.score.missingRequirements,
      verifyBody.verification.missingRequirements
    );

    sqlite.close();
  });
});
