// HTTP tests for the Yazhini tool and Session Start routes through the real
// app.js, controller and service. Everything outside the process is replaced
// or blocked, and all data is synthetic. Dashboard tool mappings are not
// exercised by these tests.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const dns = require("node:dns");
const http = require("node:http");
const childProcess = require("node:child_process");
const Module = require("node:module");

// ── Isolation: must run before anything from src/ is required ─────────────────

// Drop inherited configuration so no real database, Redis or provider setting
// can reach the app.
const KEEP_ENV = new Set(["PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR"]);
for (const key of Object.keys(process.env)) {
  if (!KEEP_ENV.has(key.toUpperCase())) delete process.env[key];
}
const SECRET = "synthetic-tool-secret";
process.env.NODE_ENV = "test";
process.env.DATABASE_URL = "postgresql://synthetic:synthetic@db.invalid:5432/synthetic";
process.env.YAZHINI_TOOL_SHARED_SECRET = SECRET;

const violations = [];
let sessionStartFixture = null;
const forbid = (what) => {
  violations.push(what);
  throw new Error(`Isolation violation: ${what}`);
};

const isEnvFile = (file) => /^\.env(\..*)?$/i.test(path.basename(String(file?.pathname ?? file)));
for (const [target, name] of [
  [fs, "readFileSync"], [fs, "readFile"], [fs, "openSync"], [fs, "open"],
  [fs, "createReadStream"], [fs.promises, "readFile"], [fs.promises, "open"],
]) {
  const original = target[name];
  target[name] = function guarded(file, ...rest) {
    if (typeof file !== "number" && isEnvFile(file)) forbid(`read of an env file (${name})`);
    return original.call(this, file, ...rest);
  };
}

// The only outbound connection allowed is the test client talking to this server.
let allowedPort = null;
const originalConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (options?.host !== "127.0.0.1" || Number(options?.port) !== allowedPort) forbid("outbound socket");
  return originalConnect.apply(this, args);
};
// Listening on and connecting to the loopback literal still calls dns.lookup.
const originalLookup = dns.lookup;
dns.lookup = (host, ...rest) => (host === "127.0.0.1" ? originalLookup(host, ...rest) : forbid("DNS lookup"));
dns.promises.lookup = async () => forbid("DNS lookup");
globalThis.fetch = async () => forbid("fetch");
for (const name of ["spawn", "exec", "execFile", "fork", "spawnSync", "execSync", "execFileSync"]) {
  childProcess[name] = () => forbid(`child process (${name})`);
}

// ── Stub database ────────────────────────────────────────────────────────────

// These routes must deny before touching data, so any access is a violation.
const database = new Proxy({}, {
  get: (_, model) => {
    if (model === "then") return undefined;
    return new Proxy({}, {
      get: (__, method) => {
        if (model === "yazhiniCall" && sessionStartFixture && method === "findFirst") {
          return async ({ where }) => where?.providerCallSid === sessionStartFixture.sid
            && where?.status?.in?.includes("IN_PROGRESS") ? { id: sessionStartFixture.callId } : null;
        }
        if (model === "yazhiniCall" && sessionStartFixture && method === "updateMany") {
          return async ({ where }) => where?.id === sessionStartFixture.callId
            && where?.status?.in?.includes("IN_PROGRESS") && !sessionStartFixture.updateFails ? { count: 1 } : { count: 0 };
        }
        return () => forbid(`database access ${String(model)}.${String(method)}`);
      },
    });
  },
});

const databasePath = require.resolve("../src/config/database");
const stubbedPackages = {
  dotenv: { config: () => ({ parsed: {} }) },
  pg: { Pool: class { constructor() { forbid("pg pool"); } } },
  "@prisma/adapter-pg": { PrismaPg: class { constructor() { forbid("Prisma adapter"); } } },
  redis: { createClient: () => forbid("Redis client") },
};
const originalLoad = Module._load;
Module._load = function isolatedLoad(request, parent, ...rest) {
  if (Object.hasOwn(stubbedPackages, request)) return stubbedPackages[request];
  if (Module._resolveFilename(request, parent) === databasePath) return database;
  return originalLoad.call(this, request, parent, ...rest);
};

const app = require("../src/app");

// ── HTTP helpers ─────────────────────────────────────────────────────────────

let server;
test.before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve, reject) => server.once("listening", resolve).once("error", reject));
  allowedPort = server.address().port;
});
test.after(() => {
  server.closeAllConnections();
  server.close();
});

test.beforeEach(() => { violations.length = 0; });
test.afterEach(() => assert.deepEqual(violations, [], "no database or outside access"));

const post = (route, body, secret, extraHeaders = {}) => new Promise((resolve, reject) => {
  const payload = JSON.stringify(body);
  const request = http.request({
    host: "127.0.0.1", port: allowedPort, method: "POST", path: route, agent: false,
    headers: {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(payload),
      ...(secret === undefined ? {} : { "x-yazhini-tool-secret": secret }),
      ...extraHeaders,
    },
  }, (response) => {
    let text = "";
    response.setEncoding("utf8");
    response.on("data", (chunk) => { text += chunk; });
    response.on("end", () => resolve({ status: response.statusCode, body: JSON.parse(text) }));
  });
  request.on("error", reject);
  request.end(payload);
});

const CONTEXT = "/api/ai/yazhini/tool-context";
const OUTCOME = "/api/ai/yazhini/tool-outcome";
const SESSION_START = "/api/ai/yazhini/session-start";
const SESSION_END = "/api/ai/yazhini/session-end";
const SESSION_START_DIAGNOSTIC = "/api/ai/yazhini/session-start-diagnostic";
const TOOL_ROUTES = [
  ["/api/ai/yazhini/tool-identity-status", (callId) => ({ callId })],
  ["/api/ai/yazhini/tool-data", (callId) => ({ callId, action: "attendance" })],
  ["/api/ai/yazhini/tool-ticket", (callId) => ({ callId, subject: "Synthetic", description: "Synthetic" })],
  ["/api/ai/yazhini/tool-escalation", (callId) => ({ callId, subject: "Synthetic", description: "Synthetic" })],
];
const outcomeFor = (callId) => ({ callId, outcomeCode: "reason_captured", missingPunchReason: "  Synthetic transit delay  " });
const ROUTES = [[CONTEXT, (callId) => ({ callId })], [OUTCOME, outcomeFor]];

// ── Tests ────────────────────────────────────────────────────────────────────

test("session claims and headers cannot bypass the required mapped callId", async () => {
  const claims = { sessionId: "synthetic-session", CallSid: "synthetic-sid", sessionBindingVerified: true };
  const headers = { "x-yazhini-session-id": "synthetic-session", "x-exotel-call-sid": "synthetic-sid" };
  for (const [route, body] of ROUTES) {
    const response = await post(route, { ...body(""), ...claims }, SECRET, headers);
    assert.equal(response.status, 400, route);
    assert.equal(response.body.success, false);
  }
});

test("a missing or wrong secret is rejected before any database access", async () => {
  const attempts = [undefined, "", "wrong", "x".repeat(SECRET.length)];
  for (const [route, body] of ROUTES) {
    for (const secret of attempts) {
      const response = await post(route, body("call-live"), secret);
      assert.equal(response.status, 401, `${route} with ${JSON.stringify(secret)}`);
      assert.equal(response.body.success, false);
      assert.equal(response.body.message, "Invalid Yazhini tool credentials.");
    }
  }
  for (const [route, body] of TOOL_ROUTES) {
    for (const secret of attempts) {
      assert.equal((await post(route, body("call-live"), secret)).status, 401, route);
    }
  }
});

test("session-start route rejects requests without its server-only bearer secret", async () => {
  const response = await post(SESSION_START, { external_id: "synthetic-sid" }, undefined, { authorization: "Bearer wrong" });
  assert.equal(response.status, 401);
  assert.equal(response.body.http_code, 401);
  assert.equal(response.body.response.http_code, 401);
});

test("Session End route enforces its dedicated bearer token before database access", async () => {
  process.env.YAZHINI_EXOTEL_SESSION_END_WEBHOOK_TOKEN = "synthetic-end-token";
  const body = { session_state: "session_end", external_id: "CA-synthetic", session_id: "session-synthetic" };
  for (const authorization of [undefined, "Bearer wrong"]) {
    const result = await post(SESSION_END, body, undefined, authorization ? { authorization } : {});
    assert.equal(result.status, 401);
    assert.equal(result.body.http_code, 401);
    assert.equal(result.body.response.http_code, 401);
  }
});

test("real Session Start route maps a synthetic active call into the validated response envelope", async (t) => {
  const previous = process.env.YAZHINI_EXOTEL_SESSION_WEBHOOK_TOKEN;
  t.after(() => {
    sessionStartFixture = null;
    previous === undefined ? delete process.env.YAZHINI_EXOTEL_SESSION_WEBHOOK_TOKEN : process.env.YAZHINI_EXOTEL_SESSION_WEBHOOK_TOKEN = previous;
  });
  process.env.YAZHINI_EXOTEL_SESSION_WEBHOOK_TOKEN = "synthetic-session-token";
  sessionStartFixture = { sid: "synthetic-exotel-sid", callId: "mapped-synthetic-clocked-call" };

  const result = await post(SESSION_START, { external_id: "synthetic-exotel-sid", conversation_id: "synthetic-conversation" }, undefined, { authorization: "Bearer synthetic-session-token" });
  assert.equal(result.status, 200);
  assert.equal(result.body.http_code, 200);
  assert.equal(result.body.method, "POST");
  assert.match(result.body.request_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.equal(result.body.response.http_code, 200);
  assert.equal(result.body.response.data.session_constants.clocked_call_id, "mapped-synthetic-clocked-call");
  assert.equal(typeof result.body.response.data.session_constants.clocked_tool_token, "string");
});

test("real Session Start route fails closed for an unmapped synthetic SID", async (t) => {
  const previous = process.env.YAZHINI_EXOTEL_SESSION_WEBHOOK_TOKEN;
  t.after(() => {
    sessionStartFixture = null;
    previous === undefined ? delete process.env.YAZHINI_EXOTEL_SESSION_WEBHOOK_TOKEN : process.env.YAZHINI_EXOTEL_SESSION_WEBHOOK_TOKEN = previous;
  });
  process.env.YAZHINI_EXOTEL_SESSION_WEBHOOK_TOKEN = "synthetic-session-token";
  sessionStartFixture = { sid: "another-synthetic-sid", callId: "mapped-synthetic-clocked-call" };

  const result = await post(SESSION_START, { external_id: "unmapped-synthetic-sid" }, undefined, { authorization: "Bearer synthetic-session-token" });
  assert.equal(result.status, 200);
  assert.equal(result.body.response.http_code, 200);
  assert.deepEqual(result.body.response.data.call_action, { type: "end", announcement: "This Clocked support call is unavailable right now." });
  assert.equal(result.body.response.data.session_constants, undefined);
});

test("alpha diagnostic returns authenticated static Session Start response fixtures", async (t) => {
  const previous = {
    publicUrl: process.env.BACKEND_PUBLIC_URL,
    token: process.env.YAZHINI_EXOTEL_SESSION_WEBHOOK_TOKEN,
  };
  t.after(() => {
    for (const [key, value] of Object.entries({
      BACKEND_PUBLIC_URL: previous.publicUrl,
      YAZHINI_EXOTEL_SESSION_WEBHOOK_TOKEN: previous.token,
    })) value === undefined ? delete process.env[key] : process.env[key] = value;
  });
  process.env.BACKEND_PUBLIC_URL = "https://api-alpha.goclocked.com";
  process.env.YAZHINI_EXOTEL_SESSION_WEBHOOK_TOKEN = "synthetic-session-token";

  const headers = { authorization: "Bearer synthetic-session-token" };
  const greeting = await post(`${SESSION_START_DIAGNOSTIC}?shape=greeting_message`, {}, undefined, headers);
  assert.equal(greeting.status, 200);
  assert.equal(typeof greeting.body.response.data.greeting_message.text, "string");
  assert.deepEqual(Object.keys(greeting.body.response.data), ["greeting_message"]);

  const callAction = await post(`${SESSION_START_DIAGNOSTIC}?shape=call_action`, {}, undefined, headers);
  assert.equal(callAction.status, 200);
  assert.deepEqual(callAction.body.response.data.call_action, {
    type: "end",
    announcement: "This is the Exotel Session Start diagnostic.",
  });

  const methodTopLevel = await post(`${SESSION_START_DIAGNOSTIC}?shape=method_top_level`, {}, undefined, headers);
  assert.equal(methodTopLevel.status, 200);
  assert.equal(methodTopLevel.body.method, "POST");
  assert.equal(typeof methodTopLevel.body.response.data.greeting_message.text, "string");
  assert.equal("method" in methodTopLevel.body.response.data, false);

  const methodInData = await post(`${SESSION_START_DIAGNOSTIC}?shape=method_in_data`, {}, undefined, headers);
  assert.equal(methodInData.status, 200);
  assert.equal(methodInData.body.response.data.method, "POST");
  assert.equal("method" in methodInData.body, false);
  assert.equal(typeof methodInData.body.response.data.greeting_message.text, "string");

  const methodRequestId = await post(`${SESSION_START_DIAGNOSTIC}?shape=method_request_id`, {}, undefined, headers);
  assert.equal(methodRequestId.status, 200);
  assert.equal(methodRequestId.body.http_code, 200);
  assert.equal(methodRequestId.body.method, "POST");
  assert.match(methodRequestId.body.request_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.equal(typeof methodRequestId.body.response.data.greeting_message.text, "string");
  const secondMethodRequestId = await post(`${SESSION_START_DIAGNOSTIC}?shape=method_request_id`, {}, undefined, headers);
  assert.notEqual(secondMethodRequestId.body.request_id, methodRequestId.body.request_id);

  const nestedHttpCode = await post(`${SESSION_START_DIAGNOSTIC}?shape=nested_http_code`, {}, undefined, headers);
  assert.equal(nestedHttpCode.status, 200);
  assert.equal(nestedHttpCode.body.http_code, 200);
  assert.equal(nestedHttpCode.body.method, "POST");
  assert.match(nestedHttpCode.body.request_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.equal(nestedHttpCode.body.response.http_code, 200);
  assert.equal(typeof nestedHttpCode.body.response.data.greeting_message.text, "string");

  assert.equal((await post(`${SESSION_START_DIAGNOSTIC}?shape=method_top_level`, {}, undefined, { authorization: "Bearer wrong" })).status, 401);
  assert.equal((await post(`${SESSION_START_DIAGNOSTIC}?shape=method_in_data`, {}, undefined, { authorization: "Bearer wrong" })).status, 401);
  assert.equal((await post(`${SESSION_START_DIAGNOSTIC}?shape=method_request_id`, {}, undefined, { authorization: "Bearer wrong" })).status, 401);
  assert.equal((await post(`${SESSION_START_DIAGNOSTIC}?shape=nested_http_code`, {}, undefined, { authorization: "Bearer wrong" })).status, 401);

  const denied = await post(SESSION_START_DIAGNOSTIC, {}, undefined, { authorization: "Bearer wrong" });
  assert.equal(denied.status, 401);

  process.env.BACKEND_PUBLIC_URL = "https://api.goclocked.com";
  const closed = await post(SESSION_START_DIAGNOSTIC, {}, undefined, headers);
  assert.equal(closed.status, 404);
  assert.equal((await post(`${SESSION_START_DIAGNOSTIC}?shape=method_top_level`, {}, undefined, headers)).status, 404);
  assert.equal((await post(`${SESSION_START_DIAGNOSTIC}?shape=method_in_data`, {}, undefined, headers)).status, 404);
  assert.equal((await post(`${SESSION_START_DIAGNOSTIC}?shape=method_request_id`, {}, undefined, headers)).status, 404);
  assert.equal((await post(`${SESSION_START_DIAGNOSTIC}?shape=nested_http_code`, {}, undefined, headers)).status, 404);
});

test("an unconfigured server secret rejects every request", async (t) => {
  delete process.env.YAZHINI_TOOL_SHARED_SECRET;
  t.after(() => { process.env.YAZHINI_TOOL_SHARED_SECRET = SECRET; });
  for (const [route, body] of ROUTES) {
    for (const secret of [undefined, "", SECRET]) {
      assert.equal((await post(route, body("call-live"), secret)).status, 401);
    }
  }
});

test("a missing, empty or over-long callId is rejected before any database access", async () => {
  for (const [route, body] of ROUTES) {
    for (const callId of [undefined, "", "c".repeat(65)]) {
      const response = await post(route, body(callId), SECRET);
      assert.equal(response.status, 400, `${route} with ${JSON.stringify(callId)}`);
      assert.equal(response.body.success, false);
    }
  }
});

test("OTP request and verification routes require an authenticated Clocked app session", async () => {
  for (const route of [
    "/api/ai/yazhini/identity/pending",
    "/api/ai/yazhini/identity/synthetic-call/otp",
    "/api/ai/yazhini/identity/synthetic-call/verify",
  ]) {
    const response = await post(route, { otp: "123456" });
    assert.equal(response.status, 401, route);
  }
});
