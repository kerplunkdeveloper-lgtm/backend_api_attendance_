#!/usr/bin/env node

// Read-only production smoke test for the authenticated content API.
// A request without credentials must be rejected by auth, but must never
// produce a gateway/server failure. This proves the route is mounted and the
// Node origin is answering without exposing tenant content.

const baseUrl = String(process.argv[2] || process.env.API_BASE_URL || "").replace(/\/$/, "");

if (!baseUrl) {
  console.error("Usage: node scripts/verify-content-api.js https://api.example.com");
  process.exit(2);
}

const request = async (path) => {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "GET",
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
  });
  return { status: response.status, body: (await response.text()).slice(0, 500) };
};

const fail = (message, result) => {
  console.error(`[content-smoke] ${message}${result ? ` status=${result.status} body=${result.body}` : ""}`);
  process.exitCode = 1;
};

const main = async () => {
  const health = await request("/api/health");
  if (health.status !== 200) fail("health endpoint is not healthy", health);

  const content = await request("/api/ai/knowledge/documents");
  // 401 is the normal response. 402/403 are also acceptable when the
  // deployment applies entitlement checks before authentication.  A 404
  // means the deployed release does not contain the route.
  if (![401, 402, 403].includes(content.status)) {
    fail("content API route is missing or failed", content);
  }

  if (!process.exitCode) {
    console.log(`[content-smoke] passed health=200 content=${content.status}`);
  }
};

main().catch((error) => fail(`origin is unreachable: ${error.message}`));
