const test = require("node:test");
const assert = require("node:assert/strict");
// Isolate callback parsing from the database and unrelated AI service.
const aiPath = require.resolve("../src/services/ai.service");
require.cache[aiPath] = {
  id: aiPath,
  filename: aiPath,
  loaded: true,
  exports: {},
};
const dbPath = require.resolve("../src/config/database");
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {},
};
const controller = require("../src/controllers/ai.controller");
delete require.cache[dbPath];
delete require.cache[aiPath];

const yazhini = require("../src/services/yazhini.service");
delete require.cache[require.resolve("../src/services/yazhini.service")];
delete require.cache[require.resolve("../src/controllers/ai.controller")];

const response = () => ({
  statusCode: 200,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
  type() { return this; },
  send(body) { this.body = body; return this; },
});

test("webhook decodes synthetic callback bodies", async (t) => {
  t.mock.method(
    yazhini,
    "verifyExotelCallbackToken",
    (token) => token === "synthetic-token",
  );
  const events = [];
  const forwardedCallIds = [];
  t.mock.method(yazhini, "processExotelStatus", async (event, _db, clockedCallId) => {
    events.push(event);
    forwardedCallIds.push(clockedCallId);
  });
  const cases = [
    ["application/json", '{"CallSid":"synthetic-sid","Status":"completed"}'],
    [
      "application/x-www-form-urlencoded",
      "CallSid=synthetic-sid&Status=completed",
    ],
    [
      "multipart/form-data; boundary=b",
      '--b\r\nContent-Disposition: form-data; name="CallSid"\r\n\r\nsynthetic-sid\r\n--b\r\nContent-Disposition: form-data; name="Status"\r\n\r\ncompleted\r\n--b--\r\n',
    ],
  ];
  for (const [type, body] of cases) {
    const res = response();
    await controller.yazhiniWebhook(
      {
        query: { token: "synthetic-token", clocked_call_id: "synthetic-clocked-row" },
        headers: { "content-type": type },
        body: Buffer.from(body),
      },
      res,
    );
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { received: true });
  }
  assert.deepEqual(
    events,
    Array(3).fill({ CallSid: "synthetic-sid", Status: "completed" }),
  );
  assert.deepEqual(forwardedCallIds, Array(3).fill("synthetic-clocked-row"));
  const denied = response();
  await controller.yazhiniWebhook(
    { query: { token: "bad" }, headers: {}, body: Buffer.from("{}") },
    denied,
  );
  assert.equal(denied.statusCode, 401);
  const unsupported = response();
  await controller.yazhiniWebhook(
    {
      query: { token: "synthetic-token" },
      headers: { "content-type": "text/plain" },
      body: Buffer.from(""),
    },
    unsupported,
  );
  assert.equal(unsupported.statusCode, 415);
  assert.equal(events.length, 3);
});

test("Passthru controller accepts only token-authenticated Exotel form payloads", async (t) => {
  const calls = [];
  t.mock.method(yazhini, "processExotelPassthru", async (event, token) => {
    calls.push({ event, token });
    return { accepted: token === "synthetic-token" };
  });
  const res = response();
  await controller.yazhiniPassthru({
    method: "POST",
    query: { token: "synthetic-token" },
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: Buffer.from("CallSid=CA-synthetic&CustomField=yazhini%3Aclocked-row"),
  }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body, "");
  assert.deepEqual(calls, [{ event: { CallSid: "CA-synthetic", CustomField: "yazhini:clocked-row" }, token: "synthetic-token" }]);
});
test("tool controllers forward synthetic inputs and return results", async (t) => {
  const input = { callId: "synthetic-call", toolToken: "synthetic-per-call-token" };
  const secret = "synthetic-secret";
  const received = [];
  t.mock.method(yazhini, "getCallContext", async (...args) => {
    received.push(["context", ...args]);
    return { purpose: "MISSING_PUNCH" };
  });
  t.mock.method(yazhini, "captureToolOutcome", async (...args) => {
    received.push(["capture", ...args]);
    return { accepted: true };
  });
  const req = { body: input, headers: { "x-yazhini-tool-secret": secret } };
  const context = response();
  await controller.yazhiniToolContext(req, context);
  const capture = response();
  await controller.yazhiniToolCapture(req, capture);
  assert.deepEqual(received, [
    ["context", input, { header: secret, token: "synthetic-per-call-token" }],
    ["capture", input, { header: secret, token: "synthetic-per-call-token" }],
  ]);
  assert.deepEqual(context.body, {
    success: true,
    data: { purpose: "MISSING_PUNCH" },
  });
  assert.deepEqual(capture.body, { success: true, data: { accepted: true } });
});

test("tool controller maps a synthetic service denial", async (t) => {
  let seen = "not-called";
  t.mock.method(yazhini, "getCallContext", async (body, secret) => {
    seen = secret;
    throw Object.assign(new Error("denied"), {
      statusCode: 401,
      code: "DENIED",
    });
  });
  const res = response();
  await controller.yazhiniToolContext(
    { body: { callId: "synthetic-call" }, headers: {} },
    res,
  );
  assert.deepEqual(seen, { header: undefined, token: undefined });
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.success, false);
  assert.equal(res.body.code, "DENIED");
});

test("session-start controller forwards the bearer token and returns Exotel session constants", async (t) => {
  const event = { external_id: "CA-synthetic" };
  const received = [];
  t.mock.method(yazhini, "createExotelSessionStartResponse", async (...args) => {
    received.push(args);
    return { session_constants: { clocked_call_id: "call-synthetic" } };
  });
  const res = response();
  await controller.yazhiniSessionStart({ body: event, headers: { authorization: "Bearer session-secret" } }, res);
  assert.deepEqual(received, [[event, "session-secret"]]);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.http_code, 200);
  assert.equal(res.body.method, "POST");
  assert.match(res.body.request_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.equal(res.body.response.http_code, 200);
  assert.deepEqual(res.body.response.data, { session_constants: { clocked_call_id: "call-synthetic" } });
});

test("session-start controller returns the documented error envelope for a bad token", async (t) => {
  t.mock.method(yazhini, "createExotelSessionStartResponse", async () => {
    throw Object.assign(new Error("bad token"), { statusCode: 401 });
  });
  const res = response();
  await controller.yazhiniSessionStart({ body: {}, headers: { authorization: "Bearer wrong" } }, res);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.http_code, 401);
  assert.equal(res.body.method, "POST");
  assert.match(res.body.request_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.equal(res.body.response.http_code, 401);
  assert.equal(res.body.response.data, null);
});

test("session-start controller preserves its fail-closed HTTP 500 response", async (t) => {
  t.mock.method(yazhini, "createExotelSessionStartResponse", async () => { throw new Error("synthetic failure"); });
  const res = response();
  await controller.yazhiniSessionStart({ body: {}, headers: { authorization: "Bearer session-secret" }, requestId: "synthetic-request" }, res);
  assert.equal(res.statusCode, 500);
  assert.equal(res.body.http_code, 500);
  assert.equal(res.body.method, "POST");
  assert.match(res.body.request_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.equal(res.body.response.http_code, 500);
  assert.equal(res.body.response.data, null);
  assert.equal(res.body.response.error_data.message, "Session setup is temporarily unavailable.");
});

test("Session End controller forwards bearer credentials and returns the established envelope", async (t) => {
  const event = { session_state: "session_end", external_id: "CA-synthetic", session_id: "session-synthetic" };
  let args;
  t.mock.method(yazhini, "captureExotelSessionEnd", async (...values) => { args = values; return { accepted: true, duplicate: false, captured: 2 }; });
  const res = response();
  await controller.yazhiniSessionEnd({ body: event, headers: { authorization: "Bearer end-secret" } }, res);
  assert.deepEqual(args.slice(0, 2), [event, "end-secret"]);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.http_code, 200);
  assert.equal(res.body.method, "POST");
  assert.match(res.body.request_id, /^[0-9a-f-]{36}$/i);
  assert.equal(res.body.response.http_code, 200);
  assert.deepEqual(res.body.response.data, { accepted: true, duplicate: false, captured: 2 });
});

test("Session End rejection diagnostics expose only allowlisted shape metadata outside production", async (t) => {
  const logger = require("../src/utils/logger");
  const error = Object.assign(new Error("Invalid or uncorrelated Exotel Session End event."), { statusCode: 400, sessionEndReasonCode: "SESSION_ID_MISSING" });
  t.mock.method(yazhini, "captureExotelSessionEnd", async () => { throw error; });
  const warnings = [];
  t.mock.method(logger, "warn", (...args) => warnings.push(args));
  const event = { session_state: "session_end", session_id: "SYNTHETIC-ID-SECRET", external_id: "CA-SYNTHETIC-SECRET", metadata: { call_sid: "CA-SYNTHETIC-SECRET" }, structured_outputs: { call_summary: "Do not log this summary" } };
  const res = response();
  await controller.yazhiniSessionEnd({ body: event, headers: { authorization: "Bearer end-secret", "content-type": "application/json" }, requestId: "shape-test-request" }, res);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.response.error_data.message, error.message);
  if (process.env.NODE_ENV === "production") return assert.equal(warnings.length, 0);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0][0], "ai.yazhini_session_end_rejected_shape");
  assert.equal(warnings[0][1].requestId, res.body.request_id);
  assert.equal(warnings[0][1].reasonCode, "SESSION_ID_MISSING");
  const logged = JSON.stringify(warnings[0][1]);
  for (const secret of ["SYNTHETIC-ID-SECRET", "CA-SYNTHETIC-SECRET", "Do not log this summary", "end-secret"]) assert.equal(logged.includes(secret), false);
  assert.equal(warnings[0][1].sessionStateIsEnd, true);
  assert.equal(warnings[0][1].sessionIdPresent, true);
  assert.equal(warnings[0][1].sessionIdType, "string");
  assert.equal(warnings[0][1].sessionIdLength, 19);
  assert.equal(warnings[0][1].externalIdLength, 19);
  assert.equal(warnings[0][1].metadataCallSidLength, 19);
  assert.equal(warnings[0][1].endTimePresent, false);
  assert.equal(warnings[0][1].structuredOutputsIsObject, true);
  assert.equal(warnings[0][1].structuredOutput_call_summaryPresent, true);
  assert.equal(warnings[0][1].structuredOutput_call_summaryLength, 23);
  assert.equal(warnings[0][1].structuredOutput_hr_query_categoryPresent, false);
});
