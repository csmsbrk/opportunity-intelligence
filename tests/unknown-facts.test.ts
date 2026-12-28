import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { scoreOpportunity } from "../src/server/engine/scorer";
import { evaluateOpportunityVerification } from "../src/server/engine/verifier";
import type { Opportunity } from "../src/shared/types";
import worker, { type Env } from "../src/worker";

function makeOpp(overrides?: Partial<Opportunity>): Opportunity {
  return {
    id: "opp-u1",
    title: "Online AI Agent Challenge",
    organiser_id: null,
    category: "ai_agent_competition",
    official_url: "https://example.org/challenge",
    registration_url: null,
    rules_url: "https://example.org/challenge/rules",
    description: "Build an AI agent online.",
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
    verification_status: "conditional",
    exclusion_reason: null,
    skill_alignment: "AI & Agents",
    estimated_hours: 15,
    last_verified_at: null,
    created_at: "2026-12-27T00:00:00.000Z",
    updated_at: "2026-12-27T00:00:00.000Z",
    ...overrides
  };
}

describe("P0-4 unknown entry cost and wagering handling", () => {
  it("does not exclude unknown cost/wagering, but blocks confirmed and lists missing checks", () => {
    const opp = makeOpp({
      entry_cost_amount: null,
      additional_wagering_required: null
    });

    const result = evaluateOpportunityVerification(opp, null, []);
    assert.equal(result.hardGatePassed, true);
    assert.equal(result.recommendedStatus, "conditional");
    assert.ok(result.missingRequirements.includes("Verification that entry is free (₱0)"));
    assert.ok(
      result.missingRequirements.includes("Verification that no wagering or deposit is required")
    );
  });

  it("does not award free-entry practicality bonus points when cost or wagering is unknown", () => {
    const verifiedFree = makeOpp({
      entry_cost_amount: 0,
      additional_wagering_required: 0
    });
    const unknownCost = makeOpp({
      entry_cost_amount: null,
      additional_wagering_required: 0
    });
    const unknownWagering = makeOpp({
      entry_cost_amount: 0,
      additional_wagering_required: null
    });

    const sampleEvidence = [
      {
        claim: "Official rules checked",
        evidence_text: "Open globally online.",
        confidence: "high" as const
      }
    ];
    const freeScore = scoreOpportunity(verifiedFree, null, sampleEvidence);
    const unknownCostScore = scoreOpportunity(unknownCost, null, sampleEvidence);
    const unknownWageringScore = scoreOpportunity(unknownWagering, null, sampleEvidence);

    assert.equal(freeScore.practicalityScore - unknownCostScore.practicalityScore, 5);
    assert.equal(freeScore.practicalityScore - unknownWageringScore.practicalityScore, 5);
  });

  it("POST /api/opportunities defaults omitted cost/wagering to null and rejects confirmed", async () => {
    let insertedEntryCost: unknown = "unset";
    let insertedWagering: unknown = "unset";

    const db = {
      prepare: (sql: string) => {
        const makeStmt = (args: unknown[] = []) => ({
          bind: (...nextArgs: unknown[]) => makeStmt(nextArgs),
          all: async () => ({ results: [] }),
          first: async () =>
            sql.includes("FROM opportunities WHERE id = ?")
              ? makeOpp({
                  entry_cost_amount: insertedEntryCost as number | null,
                  additional_wagering_required: insertedWagering as number | null
                })
              : null,
          run: async () => {
            if (sql.startsWith("INSERT INTO opportunities")) {
              insertedEntryCost = args[12];
              insertedWagering = args[14];
            }
            return { success: true };
          }
        });
        return makeStmt();
      },
      batch: async (stmts: Array<{ run: () => Promise<unknown> }>) => {
        for (const s of stmts) await s.run();
        return [];
      }
    } as unknown as D1Database;

    const env: Env = {
      DB: db,
      ASSETS: { fetch: async () => new Response("ok") } as unknown as Fetcher,
      API_AUTH_TOKEN: "test-token"
    };

    const basePayload = {
      title: "Online AI Challenge",
      category: "hackathon",
      official_url: "https://example.org/hack",
      rules_url: "https://example.org/hack/rules",
      philippines_eligibility: "confirmed",
      remote_status: "fully_remote",
      all_stages_remote_verified: 1,
      remote_payout_verified: 1,
      registration_deadline: "2030-01-01T00:00:00.000Z"
    };

    // Omitting entry_cost_amount & additional_wagering_required cannot be confirmed -> 422
    const res422 = await worker.fetch(
      new Request("https://opportunity-intelligence.ptechnology.workers.dev/api/opportunities", {
        method: "POST",
        headers: {
          Authorization: "Bearer test-token",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ ...basePayload, verification_status: "confirmed" })
      }),
      env
    );
    assert.equal(res422.status, 422);

    // Omitting cost/wagering as conditional stores NULL, not 0
    const res201 = await worker.fetch(
      new Request("https://opportunity-intelligence.ptechnology.workers.dev/api/opportunities", {
        method: "POST",
        headers: {
          Authorization: "Bearer test-token",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ ...basePayload, verification_status: "conditional" })
      }),
      env
    );
    assert.equal(res201.status, 201);
    assert.equal(insertedEntryCost, null);
    assert.equal(insertedWagering, null);
  });

  it("migration 0002 preserves verified 0 only when supported by evidence and downgrades unevidenced confirmed rows", () => {
    const db = new DatabaseSync(":memory:");
    const sql0001 = readFileSync("migrations/0001_initial_schema.sql", "utf-8");
    const sql0002 = readFileSync("migrations/0002_nullable_cost_and_wagering.sql", "utf-8");

    db.exec(sql0001);

    // Row A: confirmed WITH explicit free/no-purchase evidence -> stays 0 / 0 and confirmed
    db.exec(`
      INSERT INTO opportunities (id, title, category, official_url, entry_cost_amount, additional_wagering_required, verification_status)
      VALUES ('opp-evidenced', 'Evidenced Free Hack', 'hackathon', 'https://example.org/a', 0, 0, 'confirmed');
      INSERT INTO evidence (id, opportunity_id, source_url, source_type, claim, evidence_text, confidence)
      VALUES ('ev-a', 'opp-evidenced', 'https://example.org/a/rules', 'official_rules', 'Free entry', 'NO PURCHASE OR PAYMENT NECESSARY TO ENTER OR WIN.', 'high');
    `);

    // Row B: confirmed WITHOUT cost/wagering evidence -> becomes NULL / NULL and downgraded to conditional
    db.exec(`
      INSERT INTO opportunities (id, title, category, official_url, entry_cost_amount, additional_wagering_required, verification_status)
      VALUES ('opp-unevidenced', 'Unevidenced Confirmed Hack', 'hackathon', 'https://example.org/b', 0, 0, 'confirmed');
      INSERT INTO evidence (id, opportunity_id, source_url, source_type, claim, evidence_text, confidence)
      VALUES ('ev-b', 'opp-unevidenced', 'https://example.org/b/rules', 'official_rules', 'Open globally', 'Open to international participants.', 'high');
    `);

    // Row C: conditional with default 0/0 and no evidence -> becomes NULL / NULL
    db.exec(`
      INSERT INTO opportunities (id, title, category, official_url, entry_cost_amount, additional_wagering_required, verification_status)
      VALUES ('opp-cond', 'Conditional Hack', 'hackathon', 'https://example.org/c', 0, 0, 'conditional');
    `);

    // Row D: paid + wagering -> preserves 25 and 1
    db.exec(`
      INSERT INTO opportunities (id, title, category, official_url, entry_cost_amount, additional_wagering_required, verification_status)
      VALUES ('opp-paid', 'Paid Contest', 'other', 'https://example.org/d', 25, 1, 'excluded');
    `);

    db.exec(sql0002);

    const rowA = db
      .prepare("SELECT entry_cost_amount, additional_wagering_required, verification_status FROM opportunities WHERE id = 'opp-evidenced'")
      .get() as Record<string, unknown>;
    assert.deepEqual({ ...rowA }, {
      entry_cost_amount: 0,
      additional_wagering_required: 0,
      verification_status: "confirmed"
    });

    const rowB = db
      .prepare("SELECT entry_cost_amount, additional_wagering_required, verification_status FROM opportunities WHERE id = 'opp-unevidenced'")
      .get() as Record<string, unknown>;
    assert.deepEqual({ ...rowB }, {
      entry_cost_amount: null,
      additional_wagering_required: null,
      verification_status: "conditional"
    });

    const rowC = db
      .prepare("SELECT entry_cost_amount, additional_wagering_required, verification_status FROM opportunities WHERE id = 'opp-cond'")
      .get() as Record<string, unknown>;
    assert.deepEqual({ ...rowC }, {
      entry_cost_amount: null,
      additional_wagering_required: null,
      verification_status: "conditional"
    });

    const rowD = db
      .prepare("SELECT entry_cost_amount, additional_wagering_required, verification_status FROM opportunities WHERE id = 'opp-paid'")
      .get() as Record<string, unknown>;
    assert.deepEqual({ ...rowD }, {
      entry_cost_amount: 25,
      additional_wagering_required: 1,
      verification_status: "excluded"
    });

    const histB = db
      .prepare("SELECT previous_status, new_status FROM opportunity_history WHERE opportunity_id = 'opp-unevidenced'")
      .all() as Array<Record<string, unknown>>;
    assert.equal(histB.length, 1);
    assert.deepEqual({ ...histB[0] }, { previous_status: "confirmed", new_status: "conditional" });

    db.close();
  });
});
