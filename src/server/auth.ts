import { HttpError } from "./http";

export interface AuthEnv {
  API_AUTH_TOKEN?: string;
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
}

export interface AuthResult {
  authenticated: true;
  method: "bearer" | "cloudflare_access";
  subject?: string;
}

interface JwkKey extends JsonWebKey {
  kid?: string;
  kty?: string;
  alg?: string;
  use?: string;
}

interface JwksPayload {
  keys?: JwkKey[];
}

interface CachedJwks {
  keys: JwkKey[];
  expiresAtMs: number;
}

export interface AuthVerifyOptions {
  nowMs?: number;
  fetchImpl?: typeof fetch;
}

const JWKS_TTL_MS = 5 * 60 * 1000;
const CLOCK_SKEW_SECONDS = 60;
const jwksCache = new Map<string, CachedJwks>();

export function clearJwksCache(): void {
  jwksCache.clear();
}

function isValidRsaVerifyJwk(key: JwkKey | undefined): key is JwkKey {
  if (!key || typeof key !== "object") return false;
  if (key.kty !== "RSA") return false;
  if (typeof key.n !== "string" || key.n.length === 0) return false;
  if (typeof key.e !== "string" || key.e.length === 0) return false;
  if (key.alg !== undefined && key.alg !== "RS256") return false;
  if (key.use !== undefined && key.use !== "sig") return false;
  if (key.key_ops !== undefined) {
    if (
      !Array.isArray(key.key_ops) ||
      !key.key_ops.every((op) => typeof op === "string") ||
      !key.key_ops.includes("verify")
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Runtime-compatible constant-time string comparison.
 * Hashes both values with SHA-256 (standard Web Crypto) to fixed 32-byte digests
 * so comparison time is independent of input length and never exits early.
 */
export async function timingSafeEqualStrings(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [digestA, digestB] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b))
  ]);

  const bytesA = new Uint8Array(digestA);
  const bytesB = new Uint8Array(digestB);

  let diff = 0;
  for (let i = 0; i < bytesA.length; i++) {
    diff |= bytesA[i] ^ bytesB[i];
  }
  return diff === 0;
}

function normalizeTeamDomain(raw: string): string | null {
  const trimmed = raw.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  if (!trimmed || trimmed.includes("/") || /\s/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function base64UrlToUint8Array(segment: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) return null;
  const padded = segment.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (padded.length % 4)) % 4;
  try {
    const binary = atob(padded + "=".repeat(padLen));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function decodeBase64UrlJson<T>(segment: string): T | null {
  const bytes = base64UrlToUint8Array(segment);
  if (!bytes) return null;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const parsed = JSON.parse(text) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as T;
  } catch {
    return null;
  }
}

async function fetchJwksKeys(
  teamDomain: string,
  nowMs: number,
  forceRefresh: boolean,
  fetchImpl: typeof fetch
): Promise<JwkKey[]> {
  if (!forceRefresh) {
    const cached = jwksCache.get(teamDomain);
    if (cached && cached.expiresAtMs > nowMs) {
      return cached.keys;
    }
  }

  const certsUrl = `https://${teamDomain}/cdn-cgi/access/certs`;
  const res = await fetchImpl(certsUrl, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(8000)
  });

  if (!res.ok) {
    throw new Error(`JWKS fetch failed with HTTP ${res.status}`);
  }

  const payload = (await res.json()) as JwksPayload;
  const keys = Array.isArray(payload?.keys)
    ? payload.keys.filter((k): k is JwkKey => Boolean(k && typeof k === "object"))
    : [];

  jwksCache.set(teamDomain, {
    keys,
    expiresAtMs: nowMs + JWKS_TTL_MS
  });

  return keys;
}

export async function verifyCloudflareAccessJwt(
  token: string,
  teamDomainRaw: string,
  expectedAud: string,
  options?: AuthVerifyOptions
): Promise<{ valid: true; subject?: string } | { valid: false }> {
  const teamDomain = normalizeTeamDomain(teamDomainRaw);
  const audTarget = expectedAud.trim();
  if (!teamDomain || !audTarget) {
    return { valid: false };
  }

  const parts = token.trim().split(".");
  if (parts.length !== 3) {
    return { valid: false };
  }

  const [headerB64, payloadB64, signatureB64] = parts;
  const header = decodeBase64UrlJson<{
    alg?: unknown;
    kid?: unknown;
    typ?: unknown;
    crit?: unknown;
  }>(headerB64);
  const payload = decodeBase64UrlJson<{
    iss?: unknown;
    aud?: unknown;
    exp?: unknown;
    nbf?: unknown;
    iat?: unknown;
    sub?: unknown;
    email?: unknown;
  }>(payloadB64);
  const signatureBytes = base64UrlToUint8Array(signatureB64);

  if (!header || !payload || !signatureBytes) {
    return { valid: false };
  }

  // Reject any unsupported critical JWT headers (RFC 7515 §4.1.11)
  if (header.crit !== undefined) {
    return { valid: false };
  }

  // Strict RS256 and kid validation
  if (header.alg !== "RS256" || typeof header.kid !== "string" || header.kid.trim().length === 0) {
    return { valid: false };
  }

  const nowMs = options?.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);

  // Strict issuer validation
  const expectedIssuer = `https://${teamDomain}`;
  if (payload.iss !== expectedIssuer) {
    return { valid: false };
  }

  // Strict audience validation
  const audMatches =
    typeof payload.aud === "string"
      ? payload.aud === audTarget
      : Array.isArray(payload.aud) && payload.aud.some((a) => a === audTarget);
  if (!audMatches) {
    return { valid: false };
  }

  // Strict expiration validation
  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp) || nowSec >= payload.exp) {
    return { valid: false };
  }

  // Strict not-before validation (if present)
  if (payload.nbf !== undefined) {
    if (typeof payload.nbf !== "number" || !Number.isFinite(payload.nbf) || nowSec < payload.nbf) {
      return { valid: false };
    }
  }

  // Validate iat type and reject future iat beyond clock-skew tolerance
  if (payload.iat !== undefined) {
    if (
      typeof payload.iat !== "number" ||
      !Number.isFinite(payload.iat) ||
      payload.iat > nowSec + CLOCK_SKEW_SECONDS
    ) {
      return { valid: false };
    }
  }

  const fetchImpl = options?.fetchImpl ?? fetch;
  let matchingKey: JwkKey | undefined;

  try {
    const keys = await fetchJwksKeys(teamDomain, nowMs, false, fetchImpl);
    matchingKey = keys.find((k) => k.kid === header.kid);

    // Handle key rotation: on unknown kid, force a single JWKS refresh and re-check
    if (!matchingKey) {
      const refreshedKeys = await fetchJwksKeys(teamDomain, nowMs, true, fetchImpl);
      matchingKey = refreshedKeys.find((k) => k.kid === header.kid);
    }
  } catch {
    return { valid: false };
  }

  if (!isValidRsaVerifyJwk(matchingKey)) {
    return { valid: false };
  }

  try {
    const cryptoKey = await crypto.subtle.importKey(
      "jwk",
      matchingKey,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"]
    );

    const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
    const verified = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      cryptoKey,
      signatureBytes,
      signingInput
    );

    if (!verified) {
      return { valid: false };
    }

    const subject =
      typeof payload.email === "string"
        ? payload.email
        : typeof payload.sub === "string"
          ? payload.sub
          : undefined;

    return { valid: true, subject };
  } catch {
    return { valid: false };
  }
}

function extractBearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const match = header.match(/^Bearer\s+(\S+)$/i);
  return match ? match[1] : null;
}

export async function authenticateRequest(
  request: Request,
  env: AuthEnv,
  options?: AuthVerifyOptions
): Promise<AuthResult> {
  const bearerSecret = env.API_AUTH_TOKEN?.trim() || "";
  const cfTeamDomain = env.CF_ACCESS_TEAM_DOMAIN?.trim() || "";
  const cfAud = env.CF_ACCESS_AUD?.trim() || "";

  const bearerConfigured = bearerSecret.length > 0;
  const cfAccessConfigured = cfTeamDomain.length > 0 && cfAud.length > 0;

  // Fail closed when no authentication mechanism is configured
  if (!bearerConfigured && !cfAccessConfigured) {
    throw new HttpError(503, "Authentication is not configured");
  }

  // 1. Try Bearer token independently (invalid Bearer must NOT block valid CF Access JWT)
  if (bearerConfigured) {
    const presentedBearer = extractBearerToken(request);
    if (presentedBearer && (await timingSafeEqualStrings(presentedBearer, bearerSecret))) {
      return { authenticated: true, method: "bearer" };
    }
  }

  // 2. Try Cloudflare Access JWT independently (invalid JWT does not block valid Bearer above)
  if (cfAccessConfigured) {
    const cfJwt = request.headers.get("cf-access-jwt-assertion")?.trim();
    if (cfJwt) {
      const cfResult = await verifyCloudflareAccessJwt(cfJwt, cfTeamDomain, cfAud, options);
      if (cfResult.valid) {
        return {
          authenticated: true,
          method: "cloudflare_access",
          subject: cfResult.subject
        };
      }
    }
  }

  throw new HttpError(401, "Unauthorized");
}
