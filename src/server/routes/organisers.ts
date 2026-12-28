import { LEGITIMACY_STATUSES, type Organiser } from "../../shared/types";
import {
  HttpError,
  json,
  newId,
  optionalEnum,
  optionalHttpUrl,
  optionalString,
  parseJsonBody,
  parsePagination,
  requireString
} from "../http";

export async function handleOrganisersCollection(
  request: Request,
  db: D1Database,
  url: URL
): Promise<Response> {
  if (request.method === "GET") {
    const { limit, offset } = parsePagination(url);
    const status = url.searchParams.get("legitimacy_status");
    const search = url.searchParams.get("search")?.trim();

    const conditions: string[] = [];
    const bindings: unknown[] = [];

    if (status) {
      if (!LEGITIMACY_STATUSES.includes(status as Organiser["legitimacy_status"])) {
        throw new HttpError(
          400,
          `Invalid legitimacy_status. Allowed: ${LEGITIMACY_STATUSES.join(", ")}`
        );
      }
      conditions.push("legitimacy_status = ?");
      bindings.push(status);
    }

    if (search) {
      conditions.push("(name LIKE ? OR notes LIKE ?)");
      const pattern = `%${search}%`;
      bindings.push(pattern, pattern);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const rows = await db
      .prepare(
        `SELECT * FROM organisers ${where} ORDER BY updated_at DESC, name ASC LIMIT ? OFFSET ?`
      )
      .bind(...bindings, limit, offset)
      .all<Organiser>();

    const totalRow = await db
      .prepare(`SELECT COUNT(*) AS total FROM organisers ${where}`)
      .bind(...bindings)
      .first<{ total: number }>();

    return json({
      items: rows.results ?? [],
      total: totalRow?.total ?? 0,
      limit,
      offset
    });
  }

  if (request.method === "POST") {
    const body = await parseJsonBody(request);
    const id = newId();
    const name = requireString(body, "name", 200);
    const website_url = optionalHttpUrl(body, "website_url") ?? null;
    const legitimacy_status =
      optionalEnum(body, "legitimacy_status", LEGITIMACY_STATUSES) ?? "unverified";
    const notes = optionalString(body, "notes", 4000) ?? null;

    await db
      .prepare(
        `INSERT INTO organisers (id, name, website_url, legitimacy_status, notes)
         VALUES (?, ?, ?, ?, ?)`
      )
      .bind(id, name, website_url, legitimacy_status, notes)
      .run();

    const created = await db
      .prepare("SELECT * FROM organisers WHERE id = ?")
      .bind(id)
      .first<Organiser>();

    return json({ item: created }, 201);
  }

  throw new HttpError(405, "Method not allowed");
}

export async function handleOrganiserItem(
  request: Request,
  db: D1Database,
  id: string
): Promise<Response> {
  const existing = await db
    .prepare("SELECT * FROM organisers WHERE id = ?")
    .bind(id)
    .first<Organiser>();

  if (!existing) {
    throw new HttpError(404, "Organiser not found");
  }

  if (request.method === "GET") {
    const oppCount = await db
      .prepare("SELECT COUNT(*) AS total FROM opportunities WHERE organiser_id = ?")
      .bind(id)
      .first<{ total: number }>();

    return json({
      item: existing,
      opportunityCount: oppCount?.total ?? 0
    });
  }

  if (request.method === "PATCH") {
    const body = await parseJsonBody(request);
    const updates: string[] = [];
    const bindings: unknown[] = [];

    if ("name" in body) {
      updates.push("name = ?");
      bindings.push(requireString(body, "name", 200));
    }
    if ("website_url" in body) {
      updates.push("website_url = ?");
      bindings.push(optionalHttpUrl(body, "website_url") ?? null);
    }
    if ("legitimacy_status" in body) {
      const status = optionalEnum(body, "legitimacy_status", LEGITIMACY_STATUSES);
      if (!status) {
        throw new HttpError(400, "Field 'legitimacy_status' cannot be undefined");
      }
      updates.push("legitimacy_status = ?");
      bindings.push(status);
    }
    if ("notes" in body) {
      updates.push("notes = ?");
      bindings.push(optionalString(body, "notes", 4000) ?? null);
    }

    if (updates.length === 0) {
      throw new HttpError(400, "No valid fields provided to update");
    }

    updates.push("updated_at = CURRENT_TIMESTAMP");

    const statements: D1PreparedStatement[] = [
      db
        .prepare(`UPDATE organisers SET ${updates.join(", ")} WHERE id = ?`)
        .bind(...bindings, id)
    ];

    if (body.legitimacy_status === "excluded" && existing.legitimacy_status !== "excluded") {
      const linkedRows = await db
        .prepare(
          `SELECT id, verification_status
           FROM opportunities
           WHERE organiser_id = ?
             AND verification_status NOT IN ('excluded', 'expired')`
        )
        .bind(id)
        .all<{ id: string; verification_status: string }>();

      for (const opp of linkedRows.results ?? []) {
        statements.push(
          db
            .prepare(
              `UPDATE opportunities
               SET verification_status = 'excluded',
                   exclusion_reason = 'Organiser is marked as excluded',
                   updated_at = CURRENT_TIMESTAMP
               WHERE id = ?`
            )
            .bind(opp.id)
        );
        statements.push(
          db
            .prepare(
              `INSERT INTO opportunity_history (id, opportunity_id, previous_status, new_status, change_reason)
               VALUES (?, ?, ?, 'excluded', 'Organiser marked as excluded')`
            )
            .bind(newId(), opp.id, opp.verification_status)
        );
      }
    }

    await db.batch(statements);

    const updated = await db
      .prepare("SELECT * FROM organisers WHERE id = ?")
      .bind(id)
      .first<Organiser>();

    return json({ item: updated });
  }

  if (request.method === "DELETE") {
    const linked = await db
      .prepare("SELECT COUNT(*) AS total FROM opportunities WHERE organiser_id = ?")
      .bind(id)
      .first<{ total: number }>();

    if ((linked?.total ?? 0) > 0) {
      throw new HttpError(
        409,
        "Cannot delete organiser while opportunities still reference it"
      );
    }

    await db.prepare("DELETE FROM organisers WHERE id = ?").bind(id).run();
    return json({ deleted: true, id });
  }

  throw new HttpError(405, "Method not allowed");
}
