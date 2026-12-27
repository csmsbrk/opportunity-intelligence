import { HttpError, json } from "../http";

interface StatsRow {
  total_opportunities: number;
  confirmed: number;
  conditional: number;
  unverified: number;
  excluded: number;
  expired: number;
  free_to_enter: number;
  philippines_eligible: number;
  closing_soon: number;
  active_sources: number;
  total_organisers: number;
  total_evidence: number;
}

export async function handleStats(request: Request, db: D1Database): Promise<Response> {
  if (request.method !== "GET") {
    throw new HttpError(405, "Method not allowed");
  }

  const nowIso = new Date().toISOString();
  const sevenDaysFromNowIso = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

  const row = await db
    .prepare(
      `SELECT
        (SELECT COUNT(*) FROM opportunities) AS total_opportunities,
        (SELECT COUNT(*) FROM opportunities WHERE verification_status = 'confirmed') AS confirmed,
        (SELECT COUNT(*) FROM opportunities WHERE verification_status = 'conditional') AS conditional,
        (SELECT COUNT(*) FROM opportunities WHERE verification_status = 'unverified') AS unverified,
        (SELECT COUNT(*) FROM opportunities WHERE verification_status = 'excluded') AS excluded,
        (SELECT COUNT(*) FROM opportunities WHERE verification_status = 'expired') AS expired,
        (SELECT COUNT(*) FROM opportunities
          WHERE entry_cost_amount = 0
            AND additional_wagering_required = 0
            AND verification_status NOT IN ('excluded', 'expired')) AS free_to_enter,
        (SELECT COUNT(*) FROM opportunities
          WHERE philippines_eligibility = 'confirmed'
            AND verification_status NOT IN ('excluded', 'expired')) AS philippines_eligible,
        (SELECT COUNT(*) FROM opportunities
          WHERE verification_status IN ('confirmed', 'conditional')
            AND registration_deadline IS NOT NULL
            AND registration_deadline >= ?
            AND registration_deadline <= ?) AS closing_soon,
        (SELECT COUNT(*) FROM discovery_sources WHERE enabled = 1) AS active_sources,
        (SELECT COUNT(*) FROM organisers) AS total_organisers,
        (SELECT COUNT(*) FROM evidence) AS total_evidence`
    )
    .bind(nowIso, sevenDaysFromNowIso)
    .first<StatsRow>();

  return json({
    stats: row ?? {
      total_opportunities: 0,
      confirmed: 0,
      conditional: 0,
      unverified: 0,
      excluded: 0,
      expired: 0,
      free_to_enter: 0,
      philippines_eligible: 0,
      closing_soon: 0,
      active_sources: 0,
      total_organisers: 0,
      total_evidence: 0
    }
  });
}
