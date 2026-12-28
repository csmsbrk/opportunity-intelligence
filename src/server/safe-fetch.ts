import { HttpError } from "./http";

const MAX_URL_LENGTH = 2048;
const DEFAULT_MAX_BYTES = 512 * 1024; // 512 KiB
const DEFAULT_MAX_REDIRECTS = 3;
const DEFAULT_TIMEOUT_MS = 10_000;

const BLOCKED_EXACT_HOSTS = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data"
]);

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
  ".localdomain",
  ".lan",
  ".corp"
];

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface SafeUrlOptions {
  allowedHosts?: string[];
  fieldName?: string;
}

export interface SafeFetchOptions {
  accept: string;
  userAgent: string;
  allowedContentTypes: string[];
  allowedHosts?: string[];
  maxBytes?: number;
  maxRedirects?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface SafeFetchResult {
  text: string;
  finalUrl: string;
  contentType: string;
  status: number;
}

function isIpLiteralOrNumericHost(hostname: string): boolean {
  // Reject IPv6 literals (bracketed or containing colons)
  if (hostname.startsWith("[") || hostname.endsWith("]") || hostname.includes(":")) {
    return true;
  }

  // Reject dotted IPv4 literals and octal/hex/decimal integer IP encodings
  // Examples blocked: 127.0.0.1, 169.254.169.254, 0177.0.0.1, 0x7f000001, 2130706433
  const labels = hostname.split(".");
  if (
    labels.length >= 1 &&
    labels.length <= 4 &&
    labels.every((part) => /^(?:0x[0-9a-f]+|\d+)$/i.test(part))
  ) {
    return true;
  }

  return false;
}

function matchesAllowedHost(hostname: string, allowedHosts: string[]): boolean {
  for (const pattern of allowedHosts) {
    const normalized = pattern.trim().toLowerCase();
    if (!normalized) continue;
    if (normalized.startsWith("*.")) {
      const base = normalized.slice(2);
      if (hostname === base || hostname.endsWith(`.${base}`)) {
        return true;
      }
    } else if (hostname === normalized) {
      return true;
    }
  }
  return false;
}

/**
 * Validates that a URL is a safe public HTTPS external URL suitable for outbound Worker fetches.
 * Throws HttpError(400) on any unsafe protocol, credentials, non-443 port, IP literal,
 * private/local/internal hostname, or host allowlist violation.
 */
export function assertSafeExternalUrl(rawUrl: string, options?: SafeUrlOptions): URL {
  const fieldPrefix = options?.fieldName ? `Field '${options.fieldName}'` : "URL";

  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    throw new HttpError(400, `${fieldPrefix} must be a non-empty HTTPS URL`);
  }

  const trimmed = rawUrl.trim();
  if (trimmed.length > MAX_URL_LENGTH) {
    throw new HttpError(400, `${fieldPrefix} exceeds maximum length of ${MAX_URL_LENGTH} characters`);
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HttpError(400, `${fieldPrefix} is not a valid URL`);
  }

  if (parsed.protocol !== "https:") {
    throw new HttpError(400, `${fieldPrefix} must use the https:// protocol`);
  }

  if (parsed.username !== "" || parsed.password !== "") {
    throw new HttpError(400, `${fieldPrefix} must not contain embedded credentials`);
  }

  if (parsed.port !== "" && parsed.port !== "443") {
    throw new HttpError(400, `${fieldPrefix} must use the default HTTPS port (443)`);
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (!hostname || /\s/.test(hostname)) {
    throw new HttpError(400, `${fieldPrefix} has an invalid hostname`);
  }

  if (isIpLiteralOrNumericHost(hostname)) {
    throw new HttpError(400, `${fieldPrefix} must use a public domain name, not an IP address`);
  }

  if (!hostname.includes(".")) {
    throw new HttpError(400, `${fieldPrefix} must use a fully qualified public domain name`);
  }

  if (
    BLOCKED_EXACT_HOSTS.has(hostname) ||
    BLOCKED_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
  ) {
    throw new HttpError(400, `${fieldPrefix} points to a blocked local or internal host`);
  }

  if (options?.allowedHosts && options.allowedHosts.length > 0) {
    if (!matchesAllowedHost(hostname, options.allowedHosts)) {
      throw new HttpError(
        400,
        `${fieldPrefix} host '${hostname}' is not in the allowed host list`
      );
    }
  }

  return parsed;
}

export function getAllowedHostsForSourceType(sourceType: string): string[] | undefined {
  if (sourceType === "github_api") return ["api.github.com"];
  if (sourceType === "devpost_api") return ["devpost.com", "*.devpost.com"];
  return undefined;
}

export function assertSafeSourceUrl(
  rawUrl: string,
  sourceType: string,
  fieldName = "source_url"
): URL {
  return assertSafeExternalUrl(rawUrl, {
    allowedHosts: getAllowedHostsForSourceType(sourceType),
    fieldName
  });
}

async function readBodyWithLimit(response: Response, maxBytes: number): Promise<string> {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declaredLength = Number(contentLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      try {
        await response.body?.cancel();
      } catch {
        // ignore cancel errors
      }
      throw new Error(`Response exceeds maximum allowed size of ${maxBytes} bytes`);
    }
  }

  if (!response.body) {
    return "";
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        throw new Error(`Response exceeds maximum allowed size of ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder("utf-8", { fatal: false }).decode(combined);
}

function isAllowedContentType(contentTypeHeader: string, allowed: string[]): boolean {
  const mediaType = contentTypeHeader.split(";")[0].trim().toLowerCase();
  if (!mediaType) return false;
  return allowed.some((allowedType) => {
    const normalized = allowedType.trim().toLowerCase();
    if (mediaType === normalized) return true;
    const [prefix, subtype] = normalized.split("/");
    return Boolean(
      prefix &&
        subtype &&
        mediaType.startsWith(`${prefix}/`) &&
        mediaType.endsWith(`+${subtype}`)
    );
  });
}

export async function safeFetchText(
  rawUrl: string,
  options: SafeFetchOptions
): Promise<SafeFetchResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  let currentUrl = assertSafeExternalUrl(rawUrl, {
    allowedHosts: options.allowedHosts
  }).toString();

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const res = await fetchImpl(currentUrl, {
      method: "GET",
      headers: {
        "user-agent": options.userAgent,
        accept: options.accept
      },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs)
    });

    if (REDIRECT_STATUSES.has(res.status)) {
      try {
        await res.body?.cancel();
      } catch {
        // ignore cancel errors
      }

      if (hop >= maxRedirects) {
        throw new Error(`Too many redirects (max ${maxRedirects})`);
      }

      const location = res.headers.get("location");
      if (!location) {
        throw new Error("Redirect response missing Location header");
      }

      let resolved: string;
      try {
        resolved = new URL(location, currentUrl).toString();
      } catch {
        throw new Error("Redirect response contained an invalid Location URL");
      }

      // Re-validate every redirect target before following
      currentUrl = assertSafeExternalUrl(resolved, {
        allowedHosts: options.allowedHosts
      }).toString();
      continue;
    }

    if (!res.ok) {
      try {
        await res.body?.cancel();
      } catch {
        // ignore cancel errors
      }
      throw new Error(`HTTP ${res.status} while fetching external resource`);
    }

    const contentTypeHeader = res.headers.get("content-type") ?? "";
    if (!isAllowedContentType(contentTypeHeader, options.allowedContentTypes)) {
      try {
        await res.body?.cancel();
      } catch {
        // ignore cancel errors
      }
      throw new Error(
        `Disallowed content-type '${contentTypeHeader.split(";")[0].trim() || "unknown"}'`
      );
    }

    const text = await readBodyWithLimit(res, maxBytes);
    return {
      text,
      finalUrl: currentUrl,
      contentType: contentTypeHeader.split(";")[0].trim().toLowerCase(),
      status: res.status
    };
  }

  throw new Error(`Too many redirects (max ${maxRedirects})`);
}
