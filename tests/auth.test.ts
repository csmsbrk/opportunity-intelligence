import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import {
  authenticateRequest,
  clearJwksCache,
  timingSafeEqualStrings,
  verifyCloudflareAccessJwt,
  type AuthEnv
} from "../src/server/auth";
import { HttpError } from "../src/server/http";

function toBase64Url(input: Uint8Array | string): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function generateRsaKeyPair(kid: string) {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256"
    },
    true,
    ["sign", "verify"]
  );
  const publicJwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey & {
    kid?: string;
    alg?: string;
    use?: string;
  };
  publicJwk.kid = kid;
  publicJwk.alg = "RS256";
  publicJwk.use = "sig";
  return { privateKey: pair.privateKey, publicJwk };
}

async function signJwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  privateKey: CryptoKey
): Promise<string> {
  const headerB64 = toBase64Url(JSON.stringify(header));
  const payloadB64 = toBase64Url(JSON.stringify(payload));
  const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, signingInput);
  return `${headerB64}.${payloadB64}.${toBase64Url(new Uint8Array(sig))}`;
}

describe("timingSafeEqualStrings", () => {
  it("returns true for identical strings", async () => {
    assert.equal(await timingSafeEqualStrings("secret-token-123", "secret-token-123"), true);
  });

  it("returns false for different strings of equal length", async () => {
    assert.equal(await timingSafeEqualStrings("secret-token-123", "secret-token-124"), false);
  });

  it("returns false for different lengths", async () => {
    assert.equal(await timingSafeEqualStrings("short", "much-longer-secret"), false);
    assert.equal(await timingSafeEqualStrings("", "non-empty"), false);
  });
});

describe("verifyCloudflareAccessJwt", () => {
  const teamDomain = "myteam.cloudflareaccess.com";
  const aud = "aud-tag-123456";
  const nowMs = 1_800_000_000_000;
  const nowSec = Math.floor(nowMs / 1000);

  beforeEach(() => {
    clearJwksCache();
  });

  it("verifies a valid RS256 Cloudflare Access JWT with string or array aud", async () => {
    const key1 = await generateRsaKeyPair("kid-1");
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ keys: [key1.publicJwk] }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });

    const jwtArrayAud = await signJwt(
      { alg: "RS256", kid: "kid-1", typ: "JWT" },
      {
        iss: `https://${teamDomain}`,
        aud: [aud, "other-aud"],
        exp: nowSec + 300,
        nbf: nowSec - 10,
        iat: nowSec - 10,
        email: "dev@example.com"
      },
      key1.privateKey
    );

    const res1 = await verifyCloudflareAccessJwt(jwtArrayAud, teamDomain, aud, {
      nowMs,
      fetchImpl
    });
    assert.deepEqual(res1, { valid: true, subject: "dev@example.com" });

    const jwtStringAud = await signJwt(
      { alg: "RS256", kid: "kid-1" },
      {
        iss: `https://${teamDomain}`,
        aud,
        exp: nowSec + 60,
        sub: "user-42"
      },
      key1.privateKey
    );

    const res2 = await verifyCloudflareAccessJwt(jwtStringAud, teamDomain, aud, {
      nowMs,
      fetchImpl
    });
    assert.deepEqual(res2, { valid: true, subject: "user-42" });
  });

  it("rejects non-RS256 alg, missing kid, wrong iss, wrong aud, expired exp, future nbf, and tampered signature", async () => {
    const key1 = await generateRsaKeyPair("kid-1");
    const keyOther = await generateRsaKeyPair("kid-other");
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ keys: [key1.publicJwk] }), { status: 200 });

    const basePayload = {
      iss: `https://${teamDomain}`,
      aud: [aud],
      exp: nowSec + 300,
      nbf: nowSec - 5
    };

    const badAlg = await signJwt({ alg: "HS256", kid: "kid-1" }, basePayload, key1.privateKey);
    assert.deepEqual(
      await verifyCloudflareAccessJwt(badAlg, teamDomain, aud, { nowMs, fetchImpl }),
      { valid: false }
    );

    const missingKid = await signJwt({ alg: "RS256" }, basePayload, key1.privateKey);
    assert.deepEqual(
      await verifyCloudflareAccessJwt(missingKid, teamDomain, aud, { nowMs, fetchImpl }),
      { valid: false }
    );

    const wrongIss = await signJwt(
      { alg: "RS256", kid: "kid-1" },
      { ...basePayload, iss: "https://evil.cloudflareaccess.com" },
      key1.privateKey
    );
    assert.deepEqual(
      await verifyCloudflareAccessJwt(wrongIss, teamDomain, aud, { nowMs, fetchImpl }),
      { valid: false }
    );

    const wrongAud = await signJwt(
      { alg: "RS256", kid: "kid-1" },
      { ...basePayload, aud: ["different-aud"] },
      key1.privateKey
    );
    assert.deepEqual(
      await verifyCloudflareAccessJwt(wrongAud, teamDomain, aud, { nowMs, fetchImpl }),
      { valid: false }
    );

    const expired = await signJwt(
      { alg: "RS256", kid: "kid-1" },
      { ...basePayload, exp: nowSec },
      key1.privateKey
    );
    assert.deepEqual(
      await verifyCloudflareAccessJwt(expired, teamDomain, aud, { nowMs, fetchImpl }),
      { valid: false }
    );

    const futureNbf = await signJwt(
      { alg: "RS256", kid: "kid-1" },
      { ...basePayload, nbf: nowSec + 60 },
      key1.privateKey
    );
    assert.deepEqual(
      await verifyCloudflareAccessJwt(futureNbf, teamDomain, aud, { nowMs, fetchImpl }),
      { valid: false }
    );

    const wrongSignature = await signJwt(
      { alg: "RS256", kid: "kid-1" },
      basePayload,
      keyOther.privateKey
    );
    assert.deepEqual(
      await verifyCloudflareAccessJwt(wrongSignature, teamDomain, aud, { nowMs, fetchImpl }),
      { valid: false }
    );
  });

  it("refreshes JWKS once on key rotation and rejects unknown kid safely", async () => {
    const key1 = await generateRsaKeyPair("kid-1");
    const key2 = await generateRsaKeyPair("kid-2");
    let fetchCount = 0;

    const fetchImpl: typeof fetch = async () => {
      fetchCount++;
      const keys = fetchCount === 1 ? [key1.publicJwk] : [key1.publicJwk, key2.publicJwk];
      return new Response(JSON.stringify({ keys }), { status: 200 });
    };

    const jwt1 = await signJwt(
      { alg: "RS256", kid: "kid-1" },
      { iss: `https://${teamDomain}`, aud: [aud], exp: nowSec + 300 },
      key1.privateKey
    );
    assert.equal(
      (await verifyCloudflareAccessJwt(jwt1, teamDomain, aud, { nowMs, fetchImpl })).valid,
      true
    );
    assert.equal(fetchCount, 1);

    // Rotated key triggers single refresh and succeeds
    const jwt2 = await signJwt(
      { alg: "RS256", kid: "kid-2" },
      { iss: `https://${teamDomain}`, aud: [aud], exp: nowSec + 300 },
      key2.privateKey
    );
    assert.equal(
      (await verifyCloudflareAccessJwt(jwt2, teamDomain, aud, { nowMs, fetchImpl })).valid,
      true
    );
    assert.equal(fetchCount, 2);

    // Unknown kid triggers at most one refresh and fails closed
    const jwtUnknown = await signJwt(
      { alg: "RS256", kid: "kid-never-existed" },
      { iss: `https://${teamDomain}`, aud: [aud], exp: nowSec + 300 },
      key2.privateKey
    );
    const resUnknown = await verifyCloudflareAccessJwt(jwtUnknown, teamDomain, aud, {
      nowMs,
      fetchImpl
    });
    assert.deepEqual(resUnknown, { valid: false });
    assert.equal(fetchCount, 3);
  });

  it("enforces future iat with 60s clock-skew tolerance and rejects unsupported crit headers", async () => {
    const key1 = await generateRsaKeyPair("kid-1");
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ keys: [key1.publicJwk] }), { status: 200 });

    const basePayload = {
      iss: `https://${teamDomain}`,
      aud: [aud],
      exp: nowSec + 600
    };

    // Within 60s skew -> accepted
    const slightFutureIat = await signJwt(
      { alg: "RS256", kid: "kid-1" },
      { ...basePayload, iat: nowSec + 30 },
      key1.privateKey
    );
    assert.equal(
      (await verifyCloudflareAccessJwt(slightFutureIat, teamDomain, aud, { nowMs, fetchImpl }))
        .valid,
      true
    );

    // Beyond 60s skew -> rejected
    const farFutureIat = await signJwt(
      { alg: "RS256", kid: "kid-1" },
      { ...basePayload, iat: nowSec + 120 },
      key1.privateKey
    );
    assert.deepEqual(
      await verifyCloudflareAccessJwt(farFutureIat, teamDomain, aud, { nowMs, fetchImpl }),
      { valid: false }
    );

    // Unsupported crit header -> rejected
    const withCrit = await signJwt(
      { alg: "RS256", kid: "kid-1", crit: ["x-custom"] },
      { ...basePayload, iat: nowSec },
      key1.privateKey
    );
    assert.deepEqual(
      await verifyCloudflareAccessJwt(withCrit, teamDomain, aud, { nowMs, fetchImpl }),
      { valid: false }
    );
  });

  it("rejects invalid JWK metadata (alg, use, key_ops) and malformed signing keys", async () => {
    const key1 = await generateRsaKeyPair("kid-1");
    const validJwt = await signJwt(
      { alg: "RS256", kid: "kid-1" },
      { iss: `https://${teamDomain}`, aud: [aud], exp: nowSec + 300, iat: nowSec },
      key1.privateKey
    );

    const invalidJwks: Array<Record<string, unknown>> = [
      { ...key1.publicJwk, alg: "RS512" },
      { ...key1.publicJwk, use: "enc" },
      { ...key1.publicJwk, key_ops: ["encrypt"] },
      { ...key1.publicJwk, key_ops: ["sign"] },
      { ...key1.publicJwk, kty: "EC" },
      { ...key1.publicJwk, n: undefined },
      { ...key1.publicJwk, n: "!!!not-base64url!!!" }
    ];

    for (const badJwk of invalidJwks) {
      clearJwksCache();
      const fetchImpl: typeof fetch = async () =>
        new Response(JSON.stringify({ keys: [badJwk] }), { status: 200 });
      assert.deepEqual(
        await verifyCloudflareAccessJwt(validJwt, teamDomain, aud, { nowMs, fetchImpl }),
        { valid: false }
      );
    }
  });

  it("handles JWKS HTTP errors, network failures, and malformed JSON safely", async () => {
    const key1 = await generateRsaKeyPair("kid-1");
    const validJwt = await signJwt(
      { alg: "RS256", kid: "kid-1" },
      { iss: `https://${teamDomain}`, aud: [aud], exp: nowSec + 300, iat: nowSec },
      key1.privateKey
    );

    const failingFetchers: Array<typeof fetch> = [
      async () => new Response("server error", { status: 500 }),
      async () => {
        throw new Error("ECONNRESET");
      },
      async () => new Response("{not valid json", { status: 200 })
    ];

    for (const fetchImpl of failingFetchers) {
      clearJwksCache();
      assert.deepEqual(
        await verifyCloudflareAccessJwt(validJwt, teamDomain, aud, { nowMs, fetchImpl }),
        { valid: false }
      );
    }
  });
});

describe("authenticateRequest", () => {
  const teamDomain = "myteam.cloudflareaccess.com";
  const aud = "aud-tag-123456";
  const nowMs = 1_800_000_000_000;
  const nowSec = Math.floor(nowMs / 1000);

  beforeEach(() => {
    clearJwksCache();
  });

  it("fails closed with 503 when neither Bearer nor Cloudflare Access is configured", async () => {
    const req = new Request("https://example.workers.dev/api/stats");
    await assert.rejects(
      () => authenticateRequest(req, {}),
      (err: unknown) => err instanceof HttpError && err.status === 503
    );
  });

  it("authenticates valid Bearer token independently and rejects invalid Bearer", async () => {
    const env: AuthEnv = { API_AUTH_TOKEN: "super-secret-token" };

    const validReq = new Request("https://example.workers.dev/api/stats", {
      headers: { Authorization: "Bearer super-secret-token" }
    });
    assert.deepEqual(await authenticateRequest(validReq, env), {
      authenticated: true,
      method: "bearer"
    });

    const badReq = new Request("https://example.workers.dev/api/stats", {
      headers: { Authorization: "Bearer wrong-token" }
    });
    await assert.rejects(
      () => authenticateRequest(badReq, env),
      (err: unknown) => err instanceof HttpError && err.status === 401
    );
  });

  it("does not let an invalid Bearer token block a valid Cloudflare Access JWT, and vice versa", async () => {
    const key1 = await generateRsaKeyPair("kid-1");
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ keys: [key1.publicJwk] }), { status: 200 });

    const validJwt = await signJwt(
      { alg: "RS256", kid: "kid-1" },
      { iss: `https://${teamDomain}`, aud: [aud], exp: nowSec + 300, email: "owner@example.com" },
      key1.privateKey
    );

    const env: AuthEnv = {
      API_AUTH_TOKEN: "super-secret-token",
      CF_ACCESS_TEAM_DOMAIN: teamDomain,
      CF_ACCESS_AUD: aud
    };

    // Invalid Bearer + valid CF Access JWT -> succeeds via cloudflare_access
    const reqInvalidBearerValidJwt = new Request("https://example.workers.dev/api/stats", {
      headers: {
        Authorization: "Bearer wrong-token",
        "Cf-Access-Jwt-Assertion": validJwt
      }
    });
    assert.deepEqual(
      await authenticateRequest(reqInvalidBearerValidJwt, env, { nowMs, fetchImpl }),
      { authenticated: true, method: "cloudflare_access", subject: "owner@example.com" }
    );

    // Valid Bearer + invalid CF Access JWT -> succeeds via bearer
    const reqValidBearerInvalidJwt = new Request("https://example.workers.dev/api/stats", {
      headers: {
        Authorization: "Bearer super-secret-token",
        "Cf-Access-Jwt-Assertion": "not.a.valid.jwt"
      }
    });
    assert.deepEqual(
      await authenticateRequest(reqValidBearerInvalidJwt, env, { nowMs, fetchImpl }),
      { authenticated: true, method: "bearer" }
    );
  });
});
