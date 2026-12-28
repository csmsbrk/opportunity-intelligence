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
  optionalNullableFlag,
  optionalNumber,
  optionalString,
  parseJsonBody,
  parsePagination,
  requireHttpUrl,
  requireString
} from "../http";
import { loadEvidenceMapByOpportunityIds, scoreOpportunity } from "../engine/scorer";
import {
  evaluateOpportunityVerification,
  type VerificationResult
} from "../engine/verifier";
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

export function assertStatusAllowedByVerification(
  requestedStatus: VerificationStatus,
  verification: VerificationResult
): void {
  if (requestedStatus === "confirmed" && verification.recommendedStatus !== "confirmed") {
    throw new HttpError(
      422,
      "Cannot mark opportunity as 'confirmed' because verification requirements are not satisfied",
      {
        recommendedStatus: verification.recommendedStatus,
        violations: [
          ...verification.exclusionReasons,
          ...verification.missingRequirements
        ],
        exclusionReasons: verification.exclusionReasons,
        missingRequirements: verification.missingRequirements
      }
    );
  }

  if (!verification.hardGatePassed) {
    if (verification.recommendedStatus === "expired" && requestedStatus !== "expired") {
      throw new HttpError(
        422,
        "Cannot assign an active status to an expired opportunity",
        {
          recommendedStatus: "expired",
          violations: verification.exclusionReasons,
          exclusionReasons: verification.exclusionReasons
        }
      );
    }

    if (
      verification.recommendedStatus === "excluded" &&
      requestedStatus !== "excluded" &&
      requestedStatus !== "expired"
    ) {
      throw new HttpError(
        422,
        "Cannot assign a non-excluded status to an opportunity failing hard eligibility gates",
        {
          recommendedStatus: "excluded",
          violations: verification.exclusionReasons,
          exclusionReasons: verification.exclusionReasons
        }
      );
    }
  }
}

async function getOrganiserOrThrow(db: D1Database, organiserId: string): Promise<Organiser> {
  const row = await db
    .prepare("SELECT * FROM organisers WHERE id = ?")
    .bind(organiserId)
    .first<Organiser>();
  if (!row) {
    throw new HttpError(400, `Referenced organiser_id '${organiserId}' does not exist`);
  }
  return row;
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

    const listRows = rows.results ?? [];
    const [prefs, regionsMap, evidenceMap] = await Promise.all([
      getUserPreferences(db),
      getOpportunityRegionsMap(db),
      loadEvidenceMapByOpportunityIds(
        db,
        listRows.map((row) => row.id)
      )
    ]);
    const targetCountries = parseCountriesQueryParam(url, prefs.targetCountries);
    const nowMs = Date.now();

    const enriched = listRows.map((row) => ({
      ...row,
      score: scoreOpportunity(
        row,
        row.organiser_legitimacy ? { legitimacy_status: row.organiser_legitimacy } : null,
        evidenceMap.get(row.id) ?? [],
        nowMs,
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
    const entry_cost_amount = optionalNumber(body, "entry_cost_amount", { min: 0 }) ?? null;
    const entry_cost_currency = optionalString(body, "entry_cost_currency", 16) ?? "PHP";
    const additional_wagering_required =
      optionalNullableFlag(body, "additional_wagering_required") ?? null;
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

    const [organiser, prefs] = await Promise.all([
      organiser_id ? getOrganiserOrThrow(db, organiser_id) : Promise.resolve(null),
      getUserPreferences(db)
    ]);

    const verification = evaluateOpportunityVerification(
      {
        title,
        description,
        rules_url,
        entry_cost_amount,
        additional_wagering_required,
        philippines_eligibility,
        remote_status,
        all_stages_remote_verified,
        remote_payout_verified,
        registration_deadline,
        withdrawal_conditions,
        payment_method
      },
      organiser,
      [],
      Date.now(),
      { targetCountries: prefs.targetCountries }
    );

    assertStatusAllowedByVerification(verification_status, verification);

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
    const url = new URL(request.url);
    const [organiser, evidenceRows, historyRows, prefs, regionsMap] = await Promise.all([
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
        .all<OpportunityHistory>(),
      getUserPreferences(db),
      getOpportunityRegionsMap(db)
    ]);

    const evidence = evidenceRows.results ?? [];
    const targetCountries = parseCountriesQueryParam(url, prefs.targetCountries);
    const score = scoreOpportunity(existing, organiser, evidence, Date.now(), {
      targetCountries,
      regionMeta: regionsMap.get(id) ?? null
    });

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

    const merged: Opportunity = { ...existing };
    let resolvedOrganiser: Organiser | null | undefined;

    const setField = (column: string, value: unknown) => {
      updates.push(`${column} = ?`);
      bindings.push(value);
    };

    if ("title" in body) {
      merged.title = requireString(body, "title", 300);
      setField("title", merged.title);
    }
    if ("organiser_id" in body) {
      const organiserId = optionalString(body, "organiser_id", 128) ?? null;
      resolvedOrganiser = organiserId ? await getOrganiserOrThrow(db, organiserId) : null;
      merged.organiser_id = organiserId;
      setField("organiser_id", organiserId);
    }
    if ("category" in body) {
      merged.category = requireString(body, "category", 100);
      setField("category", merged.category);
    }
    if ("official_url" in body) {
      merged.official_url = requireHttpUrl(body, "official_url");
      setField("official_url", merged.official_url);
    }
    if ("registration_url" in body) {
      merged.registration_url = optionalHttpUrl(body, "registration_url") ?? null;
      setField("registration_url", merged.registration_url);
    }
    if ("rules_url" in body) {
      merged.rules_url = optionalHttpUrl(body, "rules_url") ?? null;
      setField("rules_url", merged.rules_url);
    }
    if ("description" in body) {
      merged.description = optionalString(body, "description", 8000) ?? null;
      setField("description", merged.description);
    }
    if ("prize_pool_amount" in body) {
      merged.prize_pool_amount = optionalNumber(body, "prize_pool_amount", { min: 0 }) ?? null;
      setField("prize_pool_amount", merged.prize_pool_amount);
    }
    if ("prize_currency" in body) {
      merged.prize_currency = optionalString(body, "prize_currency", 16) ?? null;
      setField("prize_currency", merged.prize_currency);
    }
    if ("first_prize_amount" in body) {
      merged.first_prize_amount = optionalNumber(body, "first_prize_amount", { min: 0 }) ?? null;
      setField("first_prize_amount", merged.first_prize_amount);
    }
    if ("reward_type" in body) {
      const value = optionalEnum(body, "reward_type", REWARD_TYPES);
      if (!value) throw new HttpError(400, "Field 'reward_type' is invalid");
      merged.reward_type = value;
      setField("reward_type", value);
    }
    if ("entry_cost_amount" in body) {
      const value = optionalNumber(body, "entry_cost_amount", { min: 0 });
      if (value === undefined) {
        throw new HttpError(400, "Field 'entry_cost_amount' must be a number >= 0 or null");
      }
      merged.entry_cost_amount = value;
      setField("entry_cost_amount", value);
    }
    if ("entry_cost_currency" in body) {
      merged.entry_cost_currency = requireString(body, "entry_cost_currency", 16);
      setField("entry_cost_currency", merged.entry_cost_currency);
    }
    if ("additional_wagering_required" in body) {
      const value = optionalNullableFlag(body, "additional_wagering_required");
      if (value === undefined) {
        throw new HttpError(400, "Field 'additional_wagering_required' is invalid");
      }
      merged.additional_wagering_required = value;
      setField("additional_wagering_required", value);
    }
    if ("philippines_eligibility" in body) {
      const value = optionalEnum(body, "philippines_eligibility", PHILIPPINES_ELIGIBILITY_VALUES);
      if (!value) throw new HttpError(400, "Field 'philippines_eligibility' is invalid");
      merged.philippines_eligibility = value;
      setField("philippines_eligibility", value);
    }
    if ("remote_status" in body) {
      const value = optionalEnum(body, "remote_status", REMOTE_STATUS_VALUES);
      if (!value) throw new HttpError(400, "Field 'remote_status' is invalid");
      merged.remote_status = value;
      setField("remote_status", value);
    }
    if ("all_stages_remote_verified" in body) {
      const value = optionalFlag(body, "all_stages_remote_verified");
      if (value === undefined) throw new HttpError(400, "Field 'all_stages_remote_verified' is invalid");
      merged.all_stages_remote_verified = value;
      setField("all_stages_remote_verified", value);
    }
    if ("remote_payout_verified" in body) {
      const value = optionalFlag(body, "remote_payout_verified");
      if (value === undefined) throw new HttpError(400, "Field 'remote_payout_verified' is invalid");
      merged.remote_payout_verified = value;
      setField("remote_payout_verified", value);
    }
    if ("payment_method" in body) {
      merged.payment_method = optionalString(body, "payment_method", 200) ?? null;
      setField("payment_method", merged.payment_method);
    }
    if ("withdrawal_conditions" in body) {
      merged.withdrawal_conditions = optionalString(body, "withdrawal_conditions", 2000) ?? null;
      setField("withdrawal_conditions", merged.withdrawal_conditions);
    }
    if ("registration_deadline" in body) {
      merged.registration_deadline = optionalIsoDate(body, "registration_deadline") ?? null;
      setField("registration_deadline", merged.registration_deadline);
    }
    if ("event_start" in body) {
      merged.event_start = optionalIsoDate(body, "event_start") ?? null;
      setField("event_start", merged.event_start);
    }
    if ("event_end" in body) {
      merged.event_end = optionalIsoDate(body, "event_end") ?? null;
      setField("event_end", merged.event_end);
    }
    if ("verification_status" in body) {
      const value = optionalEnum(body, "verification_status", VERIFICATION_STATUSES);
      if (!value) throw new HttpError(400, "Field 'verification_status' is invalid");
      merged.verification_status = value;
      setField("verification_status", value);
    }
    if ("exclusion_reason" in body) {
      merged.exclusion_reason = optionalString(body, "exclusion_reason", 1000) ?? null;
      setField("exclusion_reason", merged.exclusion_reason);
    }
    if ("skill_alignment" in body) {
      merged.skill_alignment = optionalString(body, "skill_alignment", 1000) ?? null;
      setField("skill_alignment", merged.skill_alignment);
    }
    if ("estimated_hours" in body) {
      merged.estimated_hours = optionalNumber(body, "estimated_hours", { min: 0 }) ?? null;
      setField("estimated_hours", merged.estimated_hours);
    }
    if ("last_verified_at" in body) {
      merged.last_verified_at = optionalIsoDate(body, "last_verified_at") ?? null;
      setField("last_verified_at", merged.last_verified_at);
    }

    if (updates.length === 0) {
      throw new HttpError(400, "No valid fields provided to update");
    }

    const [organiser, evidenceRows, prefs, regionsMap] = await Promise.all([
      resolvedOrganiser !== undefined
        ? Promise.resolve(resolvedOrganiser)
        : merged.organiser_id
          ? db
              .prepare("SELECT * FROM organisers WHERE id = ?")
              .bind(merged.organiser_id)
              .first<Organiser>()
          : Promise.resolve(null),
      db
        .prepare("SELECT * FROM evidence WHERE opportunity_id = ? ORDER BY checked_at DESC")
        .bind(id)
        .all<Evidence>(),
      getUserPreferences(db),
      getOpportunityRegionsMap(db)
    ]);

    const verification = evaluateOpportunityVerification(
      merged,
      organiser,
      evidenceRows.results ?? [],
      Date.now(),
      {
        targetCountries: prefs.targetCountries,
        regionMeta: regionsMap.get(id) ?? null
      }
    );

    assertStatusAllowedByVerification(merged.verification_status, verification);

    const changeReason =
      optionalString(body, "change_reason", 500) ?? "Verification status updated";
    const statusChanged = merged.verification_status !== existing.verification_status;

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
            merged.verification_status,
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

    // Re-evaluate parent opportunity in case newly added evidence reveals a hard exclusion
    const parent = await db
      .prepare("SELECT * FROM opportunities WHERE id = ?")
      .bind(opportunityId)
      .first<Opportunity>();
    let opportunityDowngraded = false;
    let newStatus: VerificationStatus | undefined;

    if (parent && parent.verification_status !== "excluded" && parent.verification_status !== "expired") {
      const [organiser, allEvidence, prefs, regionsMap] = await Promise.all([
        parent.organiser_id
          ? db
              .prepare("SELECT * FROM organisers WHERE id = ?")
              .bind(parent.organiser_id)
              .first<Organiser>()
          : Promise.resolve(null),
        db
          .prepare("SELECT * FROM evidence WHERE opportunity_id = ? ORDER BY checked_at DESC")
          .bind(opportunityId)
          .all<Evidence>(),
        getUserPreferences(db),
        getOpportunityRegionsMap(db)
      ]);

      const verification = evaluateOpportunityVerification(
        parent,
        organiser,
        allEvidence.results ?? [],
        Date.now(),
        {
          targetCountries: prefs.targetCountries,
          regionMeta: regionsMap.get(opportunityId) ?? null
        }
      );

      if (!verification.hardGatePassed) {
        const exclusionReason =
          verification.exclusionReasons.length > 0
            ? verification.exclusionReasons.join("; ")
            : null;
        await db.batch([
          db
            .prepare(
              `UPDATE opportunities
               SET verification_status = ?,
                   exclusion_reason = ?,
                   updated_at = CURRENT_TIMESTAMP
               WHERE id = ?`
            )
            .bind(verification.recommendedStatus, exclusionReason, opportunityId),
          db
            .prepare(
              `INSERT INTO opportunity_history (id, opportunity_id, previous_status, new_status, change_reason)
               VALUES (?, ?, ?, ?, ?)`
            )
            .bind(
              newId(),
              opportunityId,
              parent.verification_status,
              verification.recommendedStatus,
              `Evidence revealed hard-gate failure: ${exclusionReason ?? verification.recommendedStatus}`
            )
        ]);
        opportunityDowngraded = true;
        newStatus = verification.recommendedStatus;
      }
    }

    return json(
      opportunityDowngraded ? { item: created, opportunityDowngraded, newStatus } : { item: created },
      201
    );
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
    .prepare("SELECT id, opportunity_id FROM evidence WHERE id = ?")
    .bind(id)
    .first<{ id: string; opportunity_id: string }>();

  if (!existing) {
    throw new HttpError(404, "Evidence record not found");
  }

  await db.prepare("DELETE FROM evidence WHERE id = ?").bind(id).run();

  const parent = await db
    .prepare("SELECT * FROM opportunities WHERE id = ?")
    .bind(existing.opportunity_id)
    .first<Opportunity>();

  let opportunityDowngraded = false;
  let newStatus: VerificationStatus | undefined;

  if (parent && parent.verification_status === "confirmed") {
    const [organiser, remainingEvidence, prefs, regionsMap] = await Promise.all([
      parent.organiser_id
        ? db
            .prepare("SELECT * FROM organisers WHERE id = ?")
            .bind(parent.organiser_id)
            .first<Organiser>()
        : Promise.resolve(null),
      db
        .prepare("SELECT * FROM evidence WHERE opportunity_id = ? ORDER BY checked_at DESC")
        .bind(existing.opportunity_id)
        .all<Evidence>(),
      getUserPreferences(db),
      getOpportunityRegionsMap(db)
    ]);

    const verification = evaluateOpportunityVerification(
      parent,
      organiser,
      remainingEvidence.results ?? [],
      Date.now(),
      {
        targetCountries: prefs.targetCountries,
        regionMeta: regionsMap.get(existing.opportunity_id) ?? null
      }
    );

    if (verification.recommendedStatus !== "confirmed") {
      await db.batch([
        db
          .prepare(
            `UPDATE opportunities
             SET verification_status = ?,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = ?`
          )
          .bind(verification.recommendedStatus, existing.opportunity_id),
        db
          .prepare(
            `INSERT INTO opportunity_history (id, opportunity_id, previous_status, new_status, change_reason)
             VALUES (?, ?, 'confirmed', ?, 'Supporting evidence deleted; confirmation requirements no longer satisfied')`
          )
          .bind(newId(), existing.opportunity_id, verification.recommendedStatus)
      ]);
      opportunityDowngraded = true;
      newStatus = verification.recommendedStatus;
    }
  }

  return json(
    opportunityDowngraded
      ? { deleted: true, id, opportunityDowngraded, newStatus }
      : { deleted: true, id }
  );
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

  const [organiser, evidenceRows, prefs, regionsMap] = await Promise.all([
    existing.organiser_id
      ? db
          .prepare("SELECT * FROM organisers WHERE id = ?")
          .bind(existing.organiser_id)
          .first<Organiser>()
      : Promise.resolve(null),
    db
      .prepare("SELECT * FROM evidence WHERE opportunity_id = ? ORDER BY checked_at DESC")
      .bind(opportunityId)
      .all<Evidence>(),
    getUserPreferences(db),
    getOpportunityRegionsMap(db)
  ]);

  const evidence = evidenceRows.results ?? [];
  const nowMs = Date.now();
  const verificationOptions = {
    targetCountries: prefs.targetCountries,
    regionMeta: regionsMap.get(opportunityId) ?? null
  };
  const verification = evaluateOpportunityVerification(
    existing,
    organiser,
    evidence,
    nowMs,
    verificationOptions
  );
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

  const score = updated
    ? scoreOpportunity(updated, organiser, evidence, nowMs, verificationOptions)
    : null;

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
