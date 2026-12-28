import {
  EVIDENCE_CONFIDENCE_VALUES,
  PHILIPPINES_ELIGIBILITY_VALUES,
  REMOTE_STATUS_VALUES,
  REWARD_TYPES,
  VERIFICATION_STATUSES,
  type Evidence,
  type Opportunity,
  type OpportunityHistory,
  type Organiser,
  type PhilippinesEligibility,
  type RemoteStatus,
  type VerificationStatus
} from "../../shared/types";
import {
  HttpError,
  json,
  newId,
  optionalEnum,
  optionalFlag,
  optionalHttpUrl,
  optionalIsoDate,
  optionalNumber,
  optionalString,
  parseJsonBody,
  parsePagination,
  requireHttpUrl,
  requireString
} from "../http";
import { scoreOpportunity } from "../engine/scorer";
import { evaluateOpportunityVerification } from "../engine/verifier";
import {
  getOpportunityRegionsMap,
  getUserPreferences,
  parseCountriesQueryParam
} from "./preferences";

interface OpportunityListRow extends Opportunity {
  organiser_name: string | null;
  organiser_legitimacy: Organiser["legitimacy_status"] | null;
  evidence_count: number;
}

function assertConfirmationGates(candidate: {
  verification_status: VerificationStatus;
  philippines_eligibility: PhilippinesEligibility;
  remote_status: RemoteStatus;
  all_stages_remote_verified: number;
  additional_wagering_required: number;
  entry_cost_amount: number;
}): void {
  if (candidate.verification_status !== "confirmed") return;

  const violations: string[] = [];
  if (candidate.philippines_eligibility !== "confirmed") {
    violations.push("philippines_eligibility must be 'confirmed'");
  }
  if (
    candidate.remote_status !== "fully_remote" &&
    candidate.remote_status !== "hybrid_remote_eligible"
  ) {
    violations.push("remote_status must be 'fully_remote' or 'hybrid_remote_eligible'");
  }
  if (candidate.all_stages_remote_verified !== 1) {
    violations.push("all_stages_remote_verified must be 1 (true)");
  }
  if (candidate.additional_wagering_required !== 0) {
    violations.push("additional_wagering_required must be 0 (false)");
  }
  if (candidate.entry_cost_amount > 0) {
    violations.push("entry_cost_amount must be 0");
  }

  if (violations.length > 0) {
    throw new HttpError(
      422,
      "Cannot mark opportunity as 'confirmed' because hard eligibility gates are not satisfied",
      { violations }
    );
  }
}

async function assertOrganiserExists(db: D1Database, organiserId: string): Promise<void> {
  const row = await db
    .prepare("SELECT id FROM organisers WHERE id = ?")
    .bind(organiserId)
    .first<{ id: string }>();
  if (!row) {
    throw new HttpError(400, `Referenced organiser_id '${organiserId}' does not exist`);
  }
}

export async function handleOpportunitiesCollection(
  request: Request,
  db: D1Database,
  url: URL
): Promise<Response> {
  if (request.method === "GET") {
    const { limit, offset } = parsePagination(url);
    const status = url.searchParams.get("status");
    const category = url.searchParams.get("category")?.trim();
    const phEligibility = url.searchParams.get("philippines_eligibility");
    const remoteStatus = url.searchParams.get("remote_status");
    const organiserId = url.searchParams.get("organiser_id")?.trim();
    const freeOnly = url.searchParams.get("free_only");
    const search = url.searchParams.get("search")?.trim();

    const conditions: string[] = [];
    const bindings: unknown[] = [];

    if (status) {
      if (!VERIFICATION_STATUSES.includes(status as VerificationStatus)) {
        throw new HttpError(
          400,
          `Invalid status. Allowed: ${VERIFICATION_STATUSES.join(", ")}`
        );
      }
      conditions.push("o.verification_status = ?");
      bindings.push(status);
    }

    if (category) {
      conditions.push("o.category = ?");
      bindings.push(category);
    }

    if (phEligibility) {
      if (!PHILIPPINES_ELIGIBILITY_VALUES.includes(phEligibility as PhilippinesEligibility)) {
        throw new HttpError(
          400,
          `Invalid philippines_eligibility. Allowed: ${PHILIPPINES_ELIGIBILITY_VALUES.join(", ")}`
        );
      }
      conditions.push("o.philippines_eligibility = ?");
      bindings.push(phEligibility);
    }

    if (remoteStatus) {
      if (!REMOTE_STATUS_VALUES.includes(remoteStatus as RemoteStatus)) {
        throw new HttpError(
          400,
          `Invalid remote_status. Allowed: ${REMOTE_STATUS_VALUES.join(", ")}`
        );
      }
      conditions.push("o.remote_status = ?");
      bindings.push(remoteStatus);
    }

    if (organiserId) {
      conditions.push("o.organiser_id = ?");
      bindings.push(organiserId);
    }

    if (freeOnly === "1" || freeOnly === "true") {
      conditions.push("o.entry_cost_amount = 0 AND o.additional_wagering_required = 0");
    }

    if (search) {
      conditions.push("(o.title LIKE ? OR o.description LIKE ? OR o.skill_alignment LIKE ?)");
      const pattern = `%${search}%`;
      bindings.push(pattern, pattern, pattern);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const rows = await db
      .prepare(
        `SELECT
          o.*,
          org.name AS organiser_name,
          org.legitimacy_status AS organiser_legitimacy,
          (SELECT COUNT(*) FROM evidence e WHERE e.opportunity_id = o.id) AS evidence_count
         FROM opportunities o
         LEFT JOIN organisers org ON org.id = o.organiser_id
         ${where}
         ORDER BY
          CASE o.verification_status
            WHEN 'confirmed' THEN 1
            WHEN 'conditional' THEN 2
            WHEN 'unverified' THEN 3
            WHEN 'expired' THEN 4
            WHEN 'excluded' THEN 5
            ELSE 6
          END,
          CASE WHEN o.registration_deadline IS NULL THEN 1 ELSE 0 END,
          o.registration_deadline ASC,
          o.updated_at DESC
         LIMIT ? OFFSET ?`
      )
      .bind(...bindings, limit, offset)
      .all<OpportunityListRow>();

    const totalRow = await db
      .prepare(`SELECT COUNT(*) AS total FROM opportunities o ${where}`)
      .bind(...bindings)
      .first<{ total: number }>();

    const [prefs, regionsMap] = await Promise.all([
      getUserPreferences(db),
      getOpportunityRegionsMap(db)
    ]);
    const targetCountries = parseCountriesQueryParam(url, prefs.targetCountries);

    const enriched = (rows.results ?? []).map((row) => ({
      ...row,
      score: scoreOpportunity(
        row,
        row.organiser_legitimacy ? { legitimacy_status: row.organiser_legitimacy } : null,
        row.evidence_count,
        Date.now(),
        { targetCountries, regionMeta: regionsMap.get(row.id) ?? null }
      )
    }));

    if (url.searchParams.get("sort") === "score") {
      enriched.sort((a, b) => b.score.total - a.score.total);
    }

    return json({
      items: enriched,
      targetCountries,
      total: totalRow?.total ?? 0,
      limit,
      offset
    });
  }

  if (request.method === "POST") {
    const body = await parseJsonBody(request);
    const id = newId();
    const title = requireString(body, "title", 300);
    const organiser_id = optionalString(body, "organiser_id", 128) ?? null;
    const category = requireString(body, "category", 100);
    const official_url = requireHttpUrl(body, "official_url");
    const registration_url = optionalHttpUrl(body, "registration_url") ?? null;
    const rules_url = optionalHttpUrl(body, "rules_url") ?? null;
    const description = optionalString(body, "description", 8000) ?? null;
    const prize_pool_amount = optionalNumber(body, "prize_pool_amount", { min: 0 }) ?? null;
    const prize_currency = optionalString(body, "prize_currency", 16) ?? null;
    const first_prize_amount = optionalNumber(body, "first_prize_amount", { min: 0 }) ?? null;
    const reward_type = optionalEnum(body, "reward_type", REWARD_TYPES) ?? "unknown";
    const entry_cost_amount = optionalNumber(body, "entry_cost_amount", { min: 0 }) ?? 0;
    const entry_cost_currency = optionalString(body, "entry_cost_currency", 16) ?? "PHP";
    const additional_wagering_required = optionalFlag(body, "additional_wagering_required") ?? 0;
    const philippines_eligibility =
      optionalEnum(body, "philippines_eligibility", PHILIPPINES_ELIGIBILITY_VALUES) ?? "unknown";
    const remote_status =
      optionalEnum(body, "remote_status", REMOTE_STATUS_VALUES) ?? "unknown";
    const all_stages_remote_verified = optionalFlag(body, "all_stages_remote_verified") ?? 0;
    const remote_payout_verified = optionalFlag(body, "remote_payout_verified") ?? 0;
    const payment_method = optionalString(body, "payment_method", 200) ?? null;
    const withdrawal_conditions = optionalString(body, "withdrawal_conditions", 2000) ?? null;
    const registration_deadline = optionalIsoDate(body, "registration_deadline") ?? null;
    const event_start = optionalIsoDate(body, "event_start") ?? null;
    const event_end = optionalIsoDate(body, "event_end") ?? null;
    const verification_status =
      optionalEnum(body, "verification_status", VERIFICATION_STATUSES) ?? "unverified";
    const exclusion_reason = optionalString(body, "exclusion_reason", 1000) ?? null;
    const skill_alignment = optionalString(body, "skill_alignment", 1000) ?? null;
    const estimated_hours = optionalNumber(body, "estimated_hours", { min: 0 }) ?? null;
    const last_verified_at = optionalIsoDate(body, "last_verified_at") ?? null;
    const change_reason = optionalString(body, "change_reason", 500) ?? "Opportunity created";

    if (organiser_id) {
      await assertOrganiserExists(db, organiser_id);
    }

    assertConfirmationGates({
      verification_status,
      philippines_eligibility,
      remote_status,
      all_stages_remote_verified,
      additional_wagering_required,
      entry_cost_amount
    });

    await db.batch([
      db
        .prepare(
          `INSERT INTO opportunities (
            id, title, organiser_id, category, official_url, registration_url, rules_url,
            description, prize_pool_amount, prize_currency, first_prize_amount, reward_type,
            entry_cost_amount, entry_cost_currency, additional_wagering_required,
            philippines_eligibility, remote_status, all_stages_remote_verified,
            remote_payout_verified, payment_method, withdrawal_conditions,
            registration_deadline, event_start, event_end, verification_status,
            exclusion_reason, skill_alignment, estimated_hours, last_verified_at
          ) VALUES (
            ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          )`
        )
        .bind(
          id,
          title,
          organiser_id,
          category,
          official_url,
          registration_url,
          rules_url,
          description,
          prize_pool_amount,
          prize_currency,
          first_prize_amount,
          reward_type,
          entry_cost_amount,
          entry_cost_currency,
          additional_wagering_required,
          philippines_eligibility,
          remote_status,
          all_stages_remote_verified,
          remote_payout_verified,
          payment_method,
          withdrawal_conditions,
          registration_deadline,
          event_start,
          event_end,
          verification_status,
          exclusion_reason,
          skill_alignment,
          estimated_hours,
          last_verified_at
        ),
      db
        .prepare(
          `INSERT INTO opportunity_history (id, opportunity_id, previous_status, new_status, change_reason)
           VALUES (?, ?, NULL, ?, ?)`
        )
        .bind(newId(), id, verification_status, change_reason)
    ]);

    const created = await db
      .prepare("SELECT * FROM opportunities WHERE id = ?")
      .bind(id)
      .first<Opportunity>();

    return json({ item: created }, 201);
  }

  throw new HttpError(405, "Method not allowed");
}

export async function handleOpportunityItem(
  request: Request,
  db: D1Database,
  id: string
): Promise<Response> {
  const existing = await db
    .prepare("SELECT * FROM opportunities WHERE id = ?")
    .bind(id)
    .first<Opportunity>();

  if (!existing) {
    throw new HttpError(404, "Opportunity not found");
  }

  if (request.method === "GET") {
    const [organiser, evidenceRows, historyRows] = await Promise.all([
      existing.organiser_id
        ? db
            .prepare("SELECT * FROM organisers WHERE id = ?")
            .bind(existing.organiser_id)
            .first<Organiser>()
        : Promise.resolve(null),
      db
        .prepare("SELECT * FROM evidence WHERE opportunity_id = ? ORDER BY checked_at DESC")
        .bind(id)
        .all<Evidence>(),
      db
        .prepare("SELECT * FROM opportunity_history WHERE opportunity_id = ? ORDER BY changed_at DESC")
        .bind(id)
        .all<OpportunityHistory>()
    ]);

    const evidence = evidenceRows.results ?? [];
    const score = scoreOpportunity(existing, organiser, evidence.length);

    return json({
      item: existing,
      organiser,
      evidence,
      history: historyRows.results ?? [],
      score
    });
  }

  if (request.method === "PATCH") {
    const body = await parseJsonBody(request);
    const updates: string[] = [];
    const bindings: unknown[] = [];

    const nextState = {
      verification_status: existing.verification_status,
      philippines_eligibility: existing.philippines_eligibility,
      remote_status: existing.remote_status,
      all_stages_remote_verified: existing.all_stages_remote_verified,
      additional_wagering_required: existing.additional_wagering_required,
      entry_cost_amount: existing.entry_cost_amount
    };

    const setField = (column: string, value: unknown) => {
      updates.push(`${column} = ?`);
      bindings.push(value);
    };

    if ("title" in body) setField("title", requireString(body, "title", 300));
    if ("organiser_id" in body) {
      const organiserId = optionalString(body, "organiser_id", 128) ?? null;
      if (organiserId) {
        await assertOrganiserExists(db, organiserId);
      }
      setField("organiser_id", organiserId);
    }
    if ("category" in body) setField("category", requireString(body, "category", 100));
    if ("official_url" in body) setField("official_url", requireHttpUrl(body, "official_url"));
    if ("registration_url" in body) {
      setField("registration_url", optionalHttpUrl(body, "registration_url") ?? null);
    }
    if ("rules_url" in body) setField("rules_url", optionalHttpUrl(body, "rules_url") ?? null);
    if ("description" in body) setField("description", optionalString(body, "description", 8000) ?? null);
    if ("prize_pool_amount" in body) {
      setField("prize_pool_amount", optionalNumber(body, "prize_pool_amount", { min: 0 }) ?? null);
    }
    if ("prize_currency" in body) {
      setField("prize_currency", optionalString(body, "prize_currency", 16) ?? null);
    }
    if ("first_prize_amount" in body) {
      setField("first_prize_amount", optionalNumber(body, "first_prize_amount", { min: 0 }) ?? null);
    }
    if ("reward_type" in body) {
      const value = optionalEnum(body, "reward_type", REWARD_TYPES);
      if (!value) throw new HttpError(400, "Field 'reward_type' is invalid");
      setField("reward_type", value);
    }
    if ("entry_cost_amount" in body) {
      const value = optionalNumber(body, "entry_cost_amount", { min: 0 });
      if (value === null || value === undefined) {
        throw new HttpError(400, "Field 'entry_cost_amount' must be a number >= 0");
      }
      nextState.entry_cost_amount = value;
      setField("entry_cost_amount", value);
    }
    if ("entry_cost_currency" in body) {
      setField("entry_cost_currency", requireString(body, "entry_cost_currency", 16));
    }
    if ("additional_wagering_required" in body) {
      const value = optionalFlag(body, "additional_wagering_required");
      if (value === undefined) throw new HttpError(400, "Field 'additional_wagering_required' is invalid");
      nextState.additional_wagering_required = value;
      setField("additional_wagering_required", value);
    }
    if ("philippines_eligibility" in body) {
      const value = optionalEnum(body, "philippines_eligibility", PHILIPPINES_ELIGIBILITY_VALUES);
      if (!value) throw new HttpError(400, "Field 'philippines_eligibility' is invalid");
      nextState.philippines_eligibility = value;
      setField("philippines_eligibility", value);
    }
    if ("remote_status" in body) {
      const value = optionalEnum(body, "remote_status", REMOTE_STATUS_VALUES);
      if (!value) throw new HttpError(400, "Field 'remote_status' is invalid");
      nextState.remote_status = value;
      setField("remote_status", value);
    }
    if ("all_stages_remote_verified" in body) {
      const value = optionalFlag(body, "all_stages_remote_verified");
      if (value === undefined) throw new HttpError(400, "Field 'all_stages_remote_verified' is invalid");
      nextState.all_stages_remote_verified = value;
      setField("all_stages_remote_verified", value);
    }
    if ("remote_payout_verified" in body) {
      const value = optionalFlag(body, "remote_payout_verified");
      if (value === undefined) throw new HttpError(400, "Field 'remote_payout_verified' is invalid");
      setField("remote_payout_verified", value);
    }
    if ("payment_method" in body) {
      setField("payment_method", optionalString(body, "payment_method", 200) ?? null);
    }
    if ("withdrawal_conditions" in body) {
      setField("withdrawal_conditions", optionalString(body, "withdrawal_conditions", 2000) ?? null);
    }
    if ("registration_deadline" in body) {
      setField("registration_deadline", optionalIsoDate(body, "registration_deadline") ?? null);
    }
    if ("event_start" in body) setField("event_start", optionalIsoDate(body, "event_start") ?? null);
    if ("event_end" in body) setField("event_end", optionalIsoDate(body, "event_end") ?? null);
    if ("verification_status" in body) {
      const value = optionalEnum(body, "verification_status", VERIFICATION_STATUSES);
      if (!value) throw new HttpError(400, "Field 'verification_status' is invalid");
      nextState.verification_status = value;
      setField("verification_status", value);
    }
    if ("exclusion_reason" in body) {
      setField("exclusion_reason", optionalString(body, "exclusion_reason", 1000) ?? null);
    }
    if ("skill_alignment" in body) {
      setField("skill_alignment", optionalString(body, "skill_alignment", 1000) ?? null);
    }
    if ("estimated_hours" in body) {
      setField("estimated_hours", optionalNumber(body, "estimated_hours", { min: 0 }) ?? null);
    }
    if ("last_verified_at" in body) {
      setField("last_verified_at", optionalIsoDate(body, "last_verified_at") ?? null);
    }

    if (updates.length === 0) {
      throw new HttpError(400, "No valid fields provided to update");
    }

    assertConfirmationGates(nextState);

    const changeReason =
      optionalString(body, "change_reason", 500) ?? "Verification status updated";
    const statusChanged = nextState.verification_status !== existing.verification_status;

    updates.push("updated_at = CURRENT_TIMESTAMP");

    const statements: D1PreparedStatement[] = [
      db
        .prepare(`UPDATE opportunities SET ${updates.join(", ")} WHERE id = ?`)
        .bind(...bindings, id)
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
            id,
            existing.verification_status,
            nextState.verification_status,
            changeReason
          )
      );
    }

    await db.batch(statements);

    const updated = await db
      .prepare("SELECT * FROM opportunities WHERE id = ?")
      .bind(id)
      .first<Opportunity>();

    return json({ item: updated, statusChanged });
  }

  if (request.method === "DELETE") {
    await db.batch([
      db.prepare("DELETE FROM evidence WHERE opportunity_id = ?").bind(id),
      db.prepare("DELETE FROM opportunity_history WHERE opportunity_id = ?").bind(id),
      db.prepare("DELETE FROM opportunities WHERE id = ?").bind(id)
    ]);
    return json({ deleted: true, id });
  }

  throw new HttpError(405, "Method not allowed");
}

export async function handleOpportunityEvidence(
  request: Request,
  db: D1Database,
  opportunityId: string
): Promise<Response> {
  const exists = await db
    .prepare("SELECT id FROM opportunities WHERE id = ?")
    .bind(opportunityId)
    .first<{ id: string }>();

  if (!exists) {
    throw new HttpError(404, "Opportunity not found");
  }

  if (request.method === "GET") {
    const rows = await db
      .prepare("SELECT * FROM evidence WHERE opportunity_id = ? ORDER BY checked_at DESC")
      .bind(opportunityId)
      .all<Evidence>();

    return json({ items: rows.results ?? [] });
  }

  if (request.method === "POST") {
    const body = await parseJsonBody(request);
    const id = newId();
    const source_url = requireHttpUrl(body, "source_url");
    const source_type = requireString(body, "source_type", 64);
    const claim = requireString(body, "claim", 500);
    const evidence_text = optionalString(body, "evidence_text", 8000) ?? null;
    const confidence =
      optionalEnum(body, "confidence", EVIDENCE_CONFIDENCE_VALUES) ?? "unverified";

    await db
      .prepare(
        `INSERT INTO evidence (id, opportunity_id, source_url, source_type, claim, evidence_text, confidence)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(id, opportunityId, source_url, source_type, claim, evidence_text, confidence)
      .run();

    const created = await db
      .prepare("SELECT * FROM evidence WHERE id = ?")
      .bind(id)
      .first<Evidence>();

    return json({ item: created }, 201);
  }

  throw new HttpError(405, "Method not allowed");
}

export async function handleEvidenceItem(
  request: Request,
  db: D1Database,
  id: string
): Promise<Response> {
  if (request.method !== "DELETE") {
    throw new HttpError(405, "Method not allowed");
  }

  const existing = await db
    .prepare("SELECT id FROM evidence WHERE id = ?")
    .bind(id)
    .first<{ id: string }>();

  if (!existing) {
    throw new HttpError(404, "Evidence record not found");
  }

  await db.prepare("DELETE FROM evidence WHERE id = ?").bind(id).run();
  return json({ deleted: true, id });
}

export async function handleOpportunityHistory(
  request: Request,
  db: D1Database,
  opportunityId: string
): Promise<Response> {
  if (request.method !== "GET") {
    throw new HttpError(405, "Method not allowed");
  }

  const exists = await db
    .prepare("SELECT id FROM opportunities WHERE id = ?")
    .bind(opportunityId)
    .first<{ id: string }>();

  if (!exists) {
    throw new HttpError(404, "Opportunity not found");
  }

  const rows = await db
    .prepare("SELECT * FROM opportunity_history WHERE opportunity_id = ? ORDER BY changed_at DESC")
    .bind(opportunityId)
    .all<OpportunityHistory>();

  return json({ items: rows.results ?? [] });
}

export async function handleOpportunityVerify(
  request: Request,
  db: D1Database,
  opportunityId: string
): Promise<Response> {
  if (request.method !== "POST") {
    throw new HttpError(405, "Method not allowed");
  }

  const existing = await db
    .prepare("SELECT * FROM opportunities WHERE id = ?")
    .bind(opportunityId)
    .first<Opportunity>();

  if (!existing) {
    throw new HttpError(404, "Opportunity not found");
  }

  const [organiser, evidenceRows] = await Promise.all([
    existing.organiser_id
      ? db
          .prepare("SELECT * FROM organisers WHERE id = ?")
          .bind(existing.organiser_id)
          .first<Organiser>()
      : Promise.resolve(null),
    db
      .prepare("SELECT * FROM evidence WHERE opportunity_id = ? ORDER BY checked_at DESC")
      .bind(opportunityId)
      .all<Evidence>()
  ]);

  const evidence = evidenceRows.results ?? [];
  const verification = evaluateOpportunityVerification(existing, organiser, evidence);
  const exclusionReason =
    verification.exclusionReasons.length > 0
      ? verification.exclusionReasons.join("; ")
      : null;
  const statusChanged = verification.recommendedStatus !== existing.verification_status;

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE opportunities
         SET philippines_eligibility = ?,
             remote_status = ?,
             verification_status = ?,
             exclusion_reason = ?,
             last_verified_at = CURRENT_TIMESTAMP,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      )
      .bind(
        verification.philippinesEligibility,
        verification.remoteStatus,
        verification.recommendedStatus,
        exclusionReason,
        opportunityId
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
          opportunityId,
          existing.verification_status,
          verification.recommendedStatus,
          exclusionReason
            ? `Automated verification excluded: ${exclusionReason}`
            : `Automated verification set status to ${verification.recommendedStatus}`
        )
    );
  }

  await db.batch(statements);

  const updated = await db
    .prepare("SELECT * FROM opportunities WHERE id = ?")
    .bind(opportunityId)
    .first<Opportunity>();

  const score = updated ? scoreOpportunity(updated, organiser, evidence.length) : null;

  return json({
    item: updated,
    statusChanged,
    verification,
    score
  });
}

export async function handleGlobalHistory(
  request: Request,
  db: D1Database,
  url: URL
): Promise<Response> {
  if (request.method !== "GET") {
    throw new HttpError(405, "Method not allowed");
  }
  const { limit, offset } = parsePagination(url);
  const rows = await db
    .prepare(
      `SELECT
        h.*,
        o.title AS opportunity_title
       FROM opportunity_history h
       JOIN opportunities o ON o.id = h.opportunity_id
       ORDER BY h.changed_at DESC
       LIMIT ? OFFSET ?`
    )
    .bind(limit, offset)
    .all<OpportunityHistory & { opportunity_title: string }>();

  return json({ items: rows.results ?? [], limit, offset });
}
