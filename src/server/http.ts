export class HttpError extends Error {
  status: number;
  details?: unknown;

  constructor(status: number, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export const json = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store"
    }
  });

export const errorResponse = (status: number, message: string, details?: unknown): Response =>
  json(details === undefined ? { error: message } : { error: message, details }, status);

export const newId = (): string => crypto.randomUUID();

export async function parseJsonBody(request: Request): Promise<Record<string, unknown>> {
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    throw new HttpError(415, "Content-Type must be application/json");
  }

  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch {
    throw new HttpError(400, "Invalid JSON request body");
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "Request body must be a JSON object");
  }

  return parsed as Record<string, unknown>;
}

export function requireString(
  obj: Record<string, unknown>,
  field: string,
  maxLength = 500
): string {
  const value = obj[field];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new HttpError(400, `Field '${field}' must be a non-empty string`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLength) {
    throw new HttpError(400, `Field '${field}' must be at most ${maxLength} characters`);
  }
  return trimmed;
}

export function optionalString(
  obj: Record<string, unknown>,
  field: string,
  maxLength = 4000
): string | null | undefined {
  if (!(field in obj)) return undefined;
  const value = obj[field];
  if (value === null || value === "") return null;
  if (typeof value !== "string") {
    throw new HttpError(400, `Field '${field}' must be a string or null`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > maxLength) {
    throw new HttpError(400, `Field '${field}' must be at most ${maxLength} characters`);
  }
  return trimmed;
}

export function requireHttpUrl(obj: Record<string, unknown>, field: string): string {
  const value = requireString(obj, field, 2048);
  assertHttpUrl(value, field);
  return value;
}

export function optionalHttpUrl(
  obj: Record<string, unknown>,
  field: string
): string | null | undefined {
  const value = optionalString(obj, field, 2048);
  if (typeof value === "string") {
    assertHttpUrl(value, field);
  }
  return value;
}

function assertHttpUrl(value: string, field: string): void {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("Invalid protocol");
    }
  } catch {
    throw new HttpError(400, `Field '${field}' must be a valid http(s) URL`);
  }
}

export function optionalEnum<T extends readonly string[]>(
  obj: Record<string, unknown>,
  field: string,
  allowed: T
): T[number] | undefined {
  if (!(field in obj) || obj[field] === undefined) return undefined;
  const value = obj[field];
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw new HttpError(
      400,
      `Field '${field}' must be one of: ${allowed.join(", ")}`
    );
  }
  return value as T[number];
}

export function optionalNumber(
  obj: Record<string, unknown>,
  field: string,
  options?: { min?: number }
): number | null | undefined {
  if (!(field in obj)) return undefined;
  const value = obj[field];
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new HttpError(400, `Field '${field}' must be a finite number or null`);
  }
  if (options?.min !== undefined && value < options.min) {
    throw new HttpError(400, `Field '${field}' must be >= ${options.min}`);
  }
  return value;
}

export function optionalFlag(
  obj: Record<string, unknown>,
  field: string
): number | undefined {
  if (!(field in obj) || obj[field] === undefined) return undefined;
  const value = obj[field];
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value === 0 || value === 1) return value;
  throw new HttpError(400, `Field '${field}' must be a boolean or 0/1`);
}

export function optionalNullableFlag(
  obj: Record<string, unknown>,
  field: string
): number | null | undefined {
  if (!(field in obj) || obj[field] === undefined) return undefined;
  const value = obj[field];
  if (value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value === 0 || value === 1) return value;
  throw new HttpError(400, `Field '${field}' must be a boolean, 0, 1, or null`);
}

export function optionalIsoDate(
  obj: Record<string, unknown>,
  field: string
): string | null | undefined {
  const value = optionalString(obj, field, 64);
  if (typeof value === "string" && Number.isNaN(Date.parse(value))) {
    throw new HttpError(400, `Field '${field}' must be a valid ISO date/timestamp`);
  }
  return value;
}

export function parsePagination(url: URL): { limit: number; offset: number } {
  const rawLimit = url.searchParams.get("limit");
  const rawOffset = url.searchParams.get("offset");

  const limit = rawLimit === null ? 50 : Number(rawLimit);
  const offset = rawOffset === null ? 0 : Number(rawOffset);

  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new HttpError(400, "Query parameter 'limit' must be an integer between 1 and 200");
  }
  if (!Number.isInteger(offset) || offset < 0) {
    throw new HttpError(400, "Query parameter 'offset' must be a non-negative integer");
  }

  return { limit, offset };
}
