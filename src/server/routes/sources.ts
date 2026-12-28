import type { DiscoverySource } from "../../shared/types";
import {
  HttpError,
  json,
  newId,
  optionalFlag,
  optionalIsoDate,
  optionalString,
  parseJsonBody,
  parsePagination,
  requireString
} from "../http";
import { assertSafeSourceUrl } from "../safe-fetch";

export async function handleSourcesCollection(
  request: Request,
  db: D1Database,
  url: URL
): Promise<Response> {
  if (request.method === "GET") {
    const { limit, offset } = parsePagination(url);
    const enabledParam = url.searchParams.get("enabled");
    const sourceType = url.searchParams.get("source_type")?.trim();

    const conditions: string[] = [];
    const bindings: unknown[] = [];

    if (enabledParam !== null) {
      if (enabledParam !== "0" && enabledParam !== "1" && enabledParam !== "true" && enabledParam !== "false") {
        throw new HttpError(400, "Query parameter 'enabled' must be 0, 1, true, or false");
      }
      conditions.push("enabled = ?");
      bindings.push(enabledParam === "1" || enabledParam === "true" ? 1 : 0);
    }

    if (sourceType) {
      conditions.push("source_type = ?");
      bindings.push(sourceType);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const rows = await db
      .prepare(
        `SELECT * FROM discovery_sources ${where} ORDER BY created_at DESC, name ASC LIMIT ? OFFSET ?`
      )
      .bind(...bindings, limit, offset)
      .all<DiscoverySource>();

    const totalRow = await db
      .prepare(`SELECT COUNT(*) AS total FROM discovery_sources ${where}`)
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
    const source_type = requireString(body, "source_type", 64);
    const rawSourceUrl = requireString(body, "source_url", 2048);
    const source_url = assertSafeSourceUrl(rawSourceUrl, source_type, "source_url").toString();
    const enabled = optionalFlag(body, "enabled") ?? 1;

    const duplicate = await db
      .prepare("SELECT id FROM discovery_sources WHERE source_url = ?")
      .bind(source_url)
      .first<{ id: string }>();

    if (duplicate) {
      throw new HttpError(409, "A discovery source with this source_url already exists", {
        existingId: duplicate.id
      });
    }

    await db
      .prepare(
        `INSERT INTO discovery_sources (id, name, source_url, source_type, enabled)
         VALUES (?, ?, ?, ?, ?)`
      )
      .bind(id, name, source_url, source_type, enabled)
      .run();

    const created = await db
      .prepare("SELECT * FROM discovery_sources WHERE id = ?")
      .bind(id)
      .first<DiscoverySource>();

    return json({ item: created }, 201);
  }

  throw new HttpError(405, "Method not allowed");
}

export async function handleSourceItem(
  request: Request,
  db: D1Database,
  id: string
): Promise<Response> {
  const existing = await db
    .prepare("SELECT * FROM discovery_sources WHERE id = ?")
    .bind(id)
    .first<DiscoverySource>();

  if (!existing) {
    throw new HttpError(404, "Discovery source not found");
  }

  if (request.method === "GET") {
    return json({ item: existing });
  }

  if (request.method === "PATCH") {
    const body = await parseJsonBody(request);
    const updates: string[] = [];
    const bindings: unknown[] = [];

    const nextSourceType =
      "source_type" in body ? requireString(body, "source_type", 64) : existing.source_type;
    const rawNextUrl =
      "source_url" in body ? requireString(body, "source_url", 2048) : existing.source_url;

    if ("name" in body) {
      updates.push("name = ?");
      bindings.push(requireString(body, "name", 200));
    }
    if ("source_url" in body || "source_type" in body) {
      const validatedUrl = assertSafeSourceUrl(rawNextUrl, nextSourceType, "source_url").toString();
      if ("source_url" in body) {
        if (validatedUrl !== existing.source_url) {
          const duplicate = await db
            .prepare("SELECT id FROM discovery_sources WHERE source_url = ? AND id != ?")
            .bind(validatedUrl, id)
            .first<{ id: string }>();
          if (duplicate) {
            throw new HttpError(409, "A discovery source with this source_url already exists");
          }
        }
        updates.push("source_url = ?");
        bindings.push(validatedUrl);
      }
      if ("source_type" in body) {
        updates.push("source_type = ?");
        bindings.push(nextSourceType);
      }
    }
    if ("enabled" in body) {
      const enabled = optionalFlag(body, "enabled");
      if (enabled === undefined) {
        throw new HttpError(400, "Field 'enabled' must be a boolean or 0/1");
      }
      updates.push("enabled = ?");
      bindings.push(enabled);
    }
    if ("last_checked_at" in body) {
      updates.push("last_checked_at = ?");
      bindings.push(optionalIsoDate(body, "last_checked_at") ?? null);
    }
    if ("last_status" in body) {
      updates.push("last_status = ?");
      bindings.push(optionalString(body, "last_status", 200) ?? null);
    }

    if (updates.length === 0) {
      throw new HttpError(400, "No valid fields provided to update");
    }

    await db
      .prepare(`UPDATE discovery_sources SET ${updates.join(", ")} WHERE id = ?`)
      .bind(...bindings, id)
      .run();

    const updated = await db
      .prepare("SELECT * FROM discovery_sources WHERE id = ?")
      .bind(id)
      .first<DiscoverySource>();

    return json({ item: updated });
  }

  if (request.method === "DELETE") {
    await db.prepare("DELETE FROM discovery_sources WHERE id = ?").bind(id).run();
    return json({ deleted: true, id });
  }

  throw new HttpError(405, "Method not allowed");
}
