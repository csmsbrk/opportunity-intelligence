import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { HttpError } from "../src/server/http";
import {
  assertSafeExternalUrl,
  assertSafeSourceUrl,
  safeFetchText
} from "../src/server/safe-fetch";
import worker, { type Env } from "../src/worker";

describe("assertSafeExternalUrl & assertSafeSourceUrl", () => {
  it("allows valid public HTTPS URLs", () => {
    assert.equal(
      assertSafeExternalUrl("https://twilio.devpost.com/rules").hostname,
      "twilio.devpost.com"
    );
    assert.equal(
      assertSafeExternalUrl("https://example.org:443/contest").hostname,
      "example.org"
    );
  });

  it("rejects non-HTTPS protocols, credentials, non-443 ports, local/internal hosts, and IP literals", () => {
    const blockedUrls = [
      "http://example.com/rules",
      "file:///etc/passwd",
      "ftp://example.com/file",
      "javascript:alert(1)",
      "https://user:pass@example.com/rules",
      "https://example.com:8443/rules",
      "https://localhost/api",
      "https://sub.localhost/api",
      "https://service.local/api",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://internal-host/api",
      "https://127.0.0.1/admin",
      "https://169.254.169.254/latest/meta-data/",
      "https://10.0.0.1/",
      "https://172.16.0.1/",
      "https://192.168.1.1/",
      "https://100.64.0.1/",
      "https://8.8.8.8/",
      "https://2130706433/",
      "https://0x7f000001/",
      "https://0177.0.0.1/",
      "https://[::1]/",
      "https://[fe80::1]/",
      "https://[::ffff:127.0.0.1]/"
    ];

    for (const url of blockedUrls) {
      assert.throws(
        () => assertSafeExternalUrl(url),
        (err: unknown) => err instanceof HttpError && err.status === 400,
        `Expected ${url} to be blocked`
      );
    }
  });

  it("enforces source-type host allowlists", () => {
    assert.equal(
      assertSafeSourceUrl("https://api.github.com/search/repositories?q=hackathon", "github_api")
        .hostname,
      "api.github.com"
    );
    assert.throws(
      () => assertSafeSourceUrl("https://evil.example.com/search", "github_api"),
      (err: unknown) => err instanceof HttpError && err.status === 400
    );

    assert.equal(
      assertSafeSourceUrl("https://twilio.devpost.com/rules", "devpost_api").hostname,
      "twilio.devpost.com"
    );
    assert.throws(
      () => assertSafeSourceUrl("https://notdevpost.com/api", "devpost_api"),
      (err: unknown) => err instanceof HttpError && err.status === 400
    );
  });
});

describe("safeFetchText", () => {
  it("follows safe HTTPS redirects and resolves relative Location headers", async () => {
    const visited: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      visited.push(url);
      if (url === "https://example.com/start") {
        return new Response(null, {
          status: 302,
          headers: { location: "/rules" }
        });
      }
      return new Response("<html><title>Rules</title><body>Open globally</body></html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" }
      });
    };

    const res = await safeFetchText("https://example.com/start", {
      userAgent: "TestAgent/1.0",
      accept: "text/html",
      allowedContentTypes: ["text/html"],
      fetchImpl
    });

    assert.equal(res.finalUrl, "https://example.com/rules");
    assert.equal(res.contentType, "text/html");
    assert.ok(res.text.includes("Open globally"));
    assert.deepEqual(visited, ["https://example.com/start", "https://example.com/rules"]);
  });

  it("blocks redirects to unsafe hosts, HTTP downgrade, or disallowed hosts", async () => {
    const redirectTargets = [
      "http://example.com/insecure",
      "https://169.254.169.254/latest/meta-data/",
      "https://localhost/secret",
      "https://evil.example.org/payload"
    ];

    for (const target of redirectTargets) {
      let calls = 0;
      const fetchImpl: typeof fetch = async () => {
        calls++;
        return new Response(null, {
          status: 302,
          headers: { location: target }
        });
      };

      await assert.rejects(
        () =>
          safeFetchText("https://api.github.com/start", {
            userAgent: "TestAgent/1.0",
            accept: "application/json",
            allowedContentTypes: ["application/json"],
            allowedHosts: ["api.github.com"],
            fetchImpl
          }),
        (err: unknown) => err instanceof HttpError && err.status === 400
      );
      assert.equal(calls, 1, `Should not fetch redirected unsafe target ${target}`);
    }
  });

  it("rejects excessive redirects (> maxRedirects)", async () => {
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(String(input));
      const nextHop = Number(url.searchParams.get("hop") ?? "0") + 1;
      return new Response(null, {
        status: 302,
        headers: { location: `https://example.com/loop?hop=${nextHop}` }
      });
    };

    await assert.rejects(
      () =>
        safeFetchText("https://example.com/loop?hop=0", {
          userAgent: "TestAgent/1.0",
          accept: "text/html",
          allowedContentTypes: ["text/html"],
          maxRedirects: 3,
          fetchImpl
        }),
      /Too many redirects/i
    );
  });

  it("rejects disallowed content-types including cross-prefix +xml", async () => {
    const disallowedTypes = ["application/octet-stream", "image/svg+xml", ""];
    for (const ct of disallowedTypes) {
      const fetchImpl: typeof fetch = async () =>
        new Response("<svg/>", {
          status: 200,
          headers: ct ? { "content-type": ct } : {}
        });

      await assert.rejects(
        () =>
          safeFetchText("https://example.com/feed", {
            userAgent: "TestAgent/1.0",
            accept: "application/xml",
            allowedContentTypes: ["application/xml", "text/xml"],
            fetchImpl
          }),
        /Disallowed content-type/i
      );
    }
  });

  it("enforces maxBytes on both declared Content-Length and streamed responses", async () => {
    // 1. Declared Content-Length over limit
    const fetchDeclared: typeof fetch = async () =>
      new Response("tiny", {
        status: 200,
        headers: {
          "content-type": "text/plain",
          "content-length": "999999"
        }
      });

    await assert.rejects(
      () =>
        safeFetchText("https://example.com/big", {
          userAgent: "TestAgent/1.0",
          accept: "text/plain",
          allowedContentTypes: ["text/plain"],
          maxBytes: 1024,
          fetchImpl: fetchDeclared
        }),
      /exceeds maximum allowed size/i
    );

    // 2. Chunked stream with no Content-Length exceeding limit
    const fetchStreamed: typeof fetch = async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(600).fill(65));
          controller.enqueue(new Uint8Array(600).fill(66));
          controller.close();
        }
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/plain" }
      });
    };

    await assert.rejects(
      () =>
        safeFetchText("https://example.com/stream", {
          userAgent: "TestAgent/1.0",
          accept: "text/plain",
          allowedContentTypes: ["text/plain"],
          maxBytes: 1024,
          fetchImpl: fetchStreamed
        }),
      /exceeds maximum allowed size/i
    );
  });
});

describe("API ingress SSRF protection integration", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function createMockEnv(existingSource?: {
    id: string;
    name: string;
    source_url: string;
    source_type: string;
  }): Env {
    const db = {
      prepare: (sql: string) => {
        const stmt = {
          bind: () => stmt,
          all: async () => ({ results: [] }),
          first: async () => {
            if (sql.includes("FROM discovery_sources WHERE id = ?")) {
              return existingSource ?? null;
            }
            return null;
          },
          run: async () => ({ success: true })
        };
        return stmt;
      },
      batch: async () => []
    } as unknown as D1Database;

    return {
      DB: db,
      ASSETS: { fetch: async () => new Response("ok") } as unknown as Fetcher,
      API_AUTH_TOKEN: "test-token"
    };
  }

  it("rejects unsafe URLs on POST /api/agent/research with 400 without calling fetch", async () => {
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return new Response("should not happen");
    }) as typeof fetch;

    const env = createMockEnv();
    const res = await worker.fetch(
      new Request("https://opportunity-intelligence.ptechnology.workers.dev/api/agent/research", {
        method: "POST",
        headers: {
          Authorization: "Bearer test-token",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ url: "https://169.254.169.254/latest/meta-data/" })
      }),
      env
    );

    assert.equal(res.status, 400);
    assert.equal(fetchCalled, false);
  });

  it("rejects unsafe or wrong-host URLs on POST and PATCH /api/sources", async () => {
    const env = createMockEnv({
      id: "src-1",
      name: "RSS Feed",
      source_url: "https://example.org/feed.xml",
      source_type: "rss"
    });

    // POST http:// URL -> 400
    const postHttp = await worker.fetch(
      new Request("https://opportunity-intelligence.ptechnology.workers.dev/api/sources", {
        method: "POST",
        headers: {
          Authorization: "Bearer test-token",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          name: "Bad HTTP",
          source_url: "http://example.org/feed.xml",
          source_type: "rss"
        })
      }),
      env
    );
    assert.equal(postHttp.status, 400);

    // POST github_api with non-GitHub host -> 400
    const postWrongHost = await worker.fetch(
      new Request("https://opportunity-intelligence.ptechnology.workers.dev/api/sources", {
        method: "POST",
        headers: {
          Authorization: "Bearer test-token",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          name: "Spoofed GitHub",
          source_url: "https://evil.example.com/search",
          source_type: "github_api"
        })
      }),
      env
    );
    assert.equal(postWrongHost.status, 400);

    // PATCH source_type to github_api while existing URL is example.org -> 400
    const patchTypeMismatch = await worker.fetch(
      new Request("https://opportunity-intelligence.ptechnology.workers.dev/api/sources/src-1", {
        method: "PATCH",
        headers: {
          Authorization: "Bearer test-token",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ source_type: "github_api" })
      }),
      env
    );
    assert.equal(patchTypeMismatch.status, 400);
  });
});
