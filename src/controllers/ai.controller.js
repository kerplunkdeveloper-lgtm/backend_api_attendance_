const { randomUUID } = require("node:crypto");
const service = require("../services/ai.service");
const { sendControllerError, isUnexpectedServerError } = require("../utils/controllerError");
const logger = require("../utils/logger");
const yazhini = require("../services/yazhini.service");
const yazhiniHr = require("../services/yazhini-hr.service");
const wrap = (fn) => async (req, res) => { try { return res.json({ success: true, data: await fn(req) }); } catch (e) { return sendControllerError(res, e); } };
const chatInput = (req) => ({ user: req.user, conversationId: req.body.conversationId, message: req.body.message, selectedEmployeeId: req.body.selectedEmployeeId, pageContext: req.body.pageContext });
const sessionEndRequestShape = (req) => {
  const body = req.body;
  const objectBody = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const metadata = objectBody.metadata && typeof objectBody.metadata === "object" && !Array.isArray(objectBody.metadata) ? objectBody.metadata : {};
  const field = (value) => ({ present: value !== undefined && value !== null, type: value === undefined ? "undefined" : value === null ? "null" : Array.isArray(value) ? "array" : typeof value, length: typeof value === "string" ? value.length : null });
  const eventList = Array.isArray(objectBody.events) ? objectBody.events : [];
  const structuredEvent = eventList.find((entry) => entry?.event_type === "structured_outputs");
  const structuredSource = objectBody.structured_outputs !== undefined
    ? objectBody.structured_outputs
    : structuredEvent?.event_data?.structured_outputs ?? structuredEvent?.event_data;
  let structuredObject = structuredSource && typeof structuredSource === "object" && !Array.isArray(structuredSource) ? structuredSource : null;
  if (Array.isArray(structuredSource)) structuredObject = Object.fromEntries(structuredSource.filter((item) => item && typeof item.name === "string").map((item) => [item.name, item.value]));
  const shape = {
    contentType: String(req.headers?.["content-type"] || "").split(";")[0].slice(0, 80),
    bodyType: body === null ? "null" : Array.isArray(body) ? "array" : typeof body,
    sessionStatePresent: field(objectBody.session_state).present,
    sessionStateType: field(objectBody.session_state).type,
    sessionStateLength: field(objectBody.session_state).length,
    sessionStateIsEnd: objectBody.session_state === "session_end",
    sessionIdPresent: field(objectBody.session_id).present,
    sessionIdType: field(objectBody.session_id).type,
    sessionIdLength: field(objectBody.session_id).length,
    externalIdPresent: field(objectBody.external_id).present,
    externalIdType: field(objectBody.external_id).type,
    externalIdLength: field(objectBody.external_id).length,
    metadataPresent: field(objectBody.metadata).present,
    metadataType: field(objectBody.metadata).type,
    metadataCallSidPresent: field(metadata.call_sid).present,
    metadataCallSidType: field(metadata.call_sid).type,
    metadataCallSidLength: field(metadata.call_sid).length,
    conversationIdPresent: field(objectBody.conversation_id).present,
    conversationIdType: field(objectBody.conversation_id).type,
    conversationIdLength: field(objectBody.conversation_id).length,
    endTimePresent: field(objectBody.end_time).present,
    endTimeType: field(objectBody.end_time).type,
    endTimeLength: field(objectBody.end_time).length,
    structuredOutputsPresent: structuredSource !== undefined && structuredSource !== null,
    structuredOutputsType: field(structuredSource).type,
    structuredOutputsIsObject: !!structuredObject,
    structuredOutputEventPresent: !!structuredEvent,
    eventsPresent: field(objectBody.events).present,
    eventsType: field(objectBody.events).type,
  };
  for (const outputName of ["hr_query_category", "resolution_status", "verification_status", "hr_escalation", "conversation_language", "call_summary"]) {
    const output = field(structuredObject?.[outputName]);
    const prefix = `structuredOutput_${outputName}`;
    shape[`${prefix}Present`] = output.present;
    shape[`${prefix}Type`] = output.type;
    shape[`${prefix}Length`] = output.length;
  }
  return shape;
};

/**
 * Server-sent events: `status`, `delta` and `reset` while the answer is being
 * built, then exactly one `done` (the saved answer, same shape as POST /chat)
 * or `error`. `Cache-Control: no-transform` keeps compression from buffering it.
 */
async function chatStream(req, res) {
  res.status(200).set({ "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
  res.flushHeaders?.();
  const send = (event, data) => {
    if (res.writableEnded || res.destroyed) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    res.flush?.();
  };
  const heartbeat = setInterval(() => { if (!res.writableEnded) { res.write(": keep-alive\n\n"); res.flush?.(); } }, 15000);
  try {
    const result = await service.chat({ ...chatInput(req), onEvent: (event) => send(event.type, event) });
    send("done", result);
  } catch (error) {
    const explicit = Number(error?.statusCode);
    const statusCode = !Number.isInteger(explicit) && isUnexpectedServerError(error) ? 500 : (Number.isInteger(explicit) ? explicit : 500);
    if (statusCode >= 500) logger.error("ai.chat_stream_failed", { requestId: req.requestId, status: statusCode, error });
    send("error", { statusCode, code: error?.code, message: statusCode >= 500 && error?.expose !== true ? "The assistant is temporarily unavailable. Please try again." : error.message });
  } finally {
    clearInterval(heartbeat);
    res.end();
  }
}

module.exports = {
  status: wrap((req) => service.status(req.user)),
  chat: wrap((req) => service.chat(chatInput(req))),
  chatStream,
  people: wrap((req) => service.listAuthorizedEmployees(req.user)),
  conversations: wrap((req) => service.conversations(req.user)),
  messages: wrap((req) => service.messages(req.user, req.params.id)),
  removeConversation: wrap((req) => service.deleteConversation(req.user, req.params.id)),
  confirmAction: wrap((req) => service.executeAction(req.user, { conversationId: req.body.conversationId, token: req.body.token })),
  cancelAction: wrap((req) => service.cancelAction(req.user, { conversationId: req.body.conversationId, token: req.body.token })),
  prepareAction: wrap((req) => service.prepareAction(req.user, { conversationId: req.body.conversationId, tool: req.body.tool, args: req.body.args })),
  feedback: wrap((req) => service.setFeedback(req.user, req.params.id, req.body)),
  adminOverview: wrap((req) => service.adminOverview(req.user)),
  updateSettings: wrap((req) => service.updateSettings(req.user, req.body)),
  knowledge: wrap((req) => service.knowledgeList(req.user)),
  createKnowledge: wrap((req) => service.upsertKnowledge(req.user, req.body)),
  removeKnowledge: wrap((req) => service.deleteKnowledge(req.user, req.params.id)),
  yazhiniStatus: wrap(() => yazhini.getStatus()),
  async yazhiniSessionStartDiagnostic(req, res) {
    // This fixture is intentionally detached from call lookup and state updates.
    // Pin it to the known alpha host so no runtime flag or production hostname can expose it.
    let alphaHost = false;
    try {
      alphaHost = new URL(String(process.env.BACKEND_PUBLIC_URL || "")).hostname === "api-alpha.goclocked.com";
    } catch { /* A missing or malformed URL keeps this endpoint closed. */ }
    if (!alphaHost) {
      return res.status(404).json({ http_code: 404, response: { data: null, error_data: { message: "Not found." } } });
    }

    const authorization = String(req.headers.authorization || "");
    const token = authorization.match(/^Bearer\s+(.+)$/i)?.[1] || "";
    if (!yazhini.verifyExotelSessionWebhookToken(token)) {
      return res.status(401).json({ http_code: 401, response: { data: null, error_data: { message: "Invalid session webhook credentials." } } });
    }

    const shape = String(req.query?.shape || "greeting_message");
    if (shape === "greeting_message") {
      return res.status(200).json({ http_code: 200, response: { data: { greeting_message: { text: "Hello. This is the Exotel Session Start diagnostic." } } } });
    }
    if (shape === "call_action") {
      return res.status(200).json({ http_code: 200, response: { data: { call_action: { type: "end", announcement: "This is the Exotel Session Start diagnostic." } } } });
    }
    if (shape === "method_top_level") {
      return res.status(200).json({ http_code: 200, method: "POST", response: { data: { greeting_message: { text: "Hello. This is the Exotel Session Start diagnostic." } } } });
    }
    if (shape === "method_in_data") {
      return res.status(200).json({ http_code: 200, response: { data: { method: "POST", greeting_message: { text: "Hello. This is the Exotel Session Start diagnostic." } } } });
    }
    if (shape === "method_request_id") {
      return res.status(200).json({ http_code: 200, method: "POST", request_id: randomUUID(), response: { data: { greeting_message: { text: "Hello. This is the Exotel Session Start diagnostic." } } } });
    }
    if (shape === "nested_http_code") {
      return res.status(200).json({ http_code: 200, method: "POST", request_id: randomUUID(), response: { http_code: 200, data: { greeting_message: { text: "Hello. This is the Exotel Session Start diagnostic." } } } });
    }
    return res.status(400).json({ http_code: 400, response: { data: null, error_data: { message: "Unsupported diagnostic response shape." } } });
  },
  yazhiniCalls: wrap((req) => yazhini.listCalls(req.user, req.query)),
  yazhiniEmployees: wrap((req) => yazhini.listEligibleEmployees(req.user)),
  yazhiniInitiate: wrap((req) => yazhini.initiateCall(req.user, req.body)),
  yazhiniIdentityPending: wrap((req) => yazhiniHr.listPendingCalls(req.user)),
  yazhiniRequestOtp: wrap((req) => yazhiniHr.requestOtp(req.user, req.params.callId)),
  yazhiniVerifyOtp: wrap((req) => yazhiniHr.verifyOtp(req.user, req.params.callId, req.body?.otp)),
  async yazhiniSessionStart(req, res) {
    const authorization = String(req.headers.authorization || "");
    const token = authorization.match(/^Bearer\s+(.+)$/i)?.[1] || "";
    try {
      const data = await yazhini.createExotelSessionStartResponse(req.body, token);
      return res.status(200).json({ http_code: 200, method: "POST", request_id: randomUUID(), response: { http_code: 200, data } });
    } catch (error) {
      if (error?.statusCode === 401) {
        return res.status(401).json({ http_code: 401, method: "POST", request_id: randomUUID(), response: { http_code: 401, data: null, error_data: { message: "Invalid session webhook credentials." } } });
      }
      logger.error("ai.yazhini_session_start_failed", { requestId: req.requestId, error });
      return res.status(500).json({ http_code: 500, method: "POST", request_id: randomUUID(), response: { http_code: 500, data: null, error_data: { message: "Session setup is temporarily unavailable." } } });
    }
  },
  async yazhiniSessionEnd(req, res) {
    const authorization = String(req.headers.authorization || "");
    const token = authorization.match(/^Bearer\s+(.+)$/i)?.[1] || "";
    const requestId = randomUUID();
    try {
      const data = await yazhini.captureExotelSessionEnd(req.body, token);
      return res.status(200).json({ http_code: 200, method: "POST", request_id: requestId, response: { http_code: 200, data } });
    } catch (error) {
      const statusCode = [400, 401, 404, 409].includes(error?.statusCode) ? error.statusCode : 500;
      if (statusCode !== 401 && statusCode !== 500 && process.env.NODE_ENV !== "production") {
        const reasonCode = typeof error?.sessionEndReasonCode === "string" && /^[A-Z0-9_]{3,64}$/.test(error.sessionEndReasonCode) ? error.sessionEndReasonCode : statusCode === 400 ? "EVENT_VALIDATION_FAILED" : statusCode === 404 ? "CALL_MAPPING_NOT_FOUND" : "CALL_MAPPING_CONFLICT";
        logger.warn("ai.yazhini_session_end_rejected_shape", { requestId, status: statusCode, reasonCode, ...sessionEndRequestShape(req) });
      }
      if (statusCode === 500) logger.error("ai.yazhini_session_end_failed", { requestId: req.requestId, error });
      const message = statusCode === 401 ? "Invalid Session End credentials." : statusCode === 500 ? "Session reporting is temporarily unavailable." : error.message;
      return res.status(statusCode).json({ http_code: statusCode, method: "POST", request_id: requestId, response: { http_code: statusCode, data: null, error_data: { message } } });
    }
  },
  async yazhiniWebhook(req, res) {
    if (!yazhini.verifyExotelCallbackToken(req.query.token)) return res.status(401).json({ success: false, message: "Invalid provider callback token." });
    try {
      const contentType = String(req.headers["content-type"] || "");
      const raw = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : "";
      let event = {};
      if (contentType.includes("application/json")) event = JSON.parse(raw);
      else if (contentType.includes("application/x-www-form-urlencoded")) event = Object.fromEntries(new URLSearchParams(raw));
      else if (contentType.includes("multipart/form-data")) {
        const boundary = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
        if (!boundary) return res.status(400).json({ received: false });
        const delimiter = boundary[1] || boundary[2];
        for (const part of raw.split(`--${delimiter}`)) {
          const match = part.match(/name="([^"]+)"\r?\n\r?\n([\s\S]*?)\r?\n$/);
          if (match) event[match[1]] = match[2];
        }
      } else return res.status(415).json({ received: false });
      await yazhini.processExotelStatus(event, undefined, req.query.clocked_call_id || null);
      return res.status(200).json({ received: true });
    } catch (error) {
      logger.error("ai.yazhini_webhook_failed", { requestId: req.requestId, error });
      return res.status(500).json({ received: false });
    }
  },
  async yazhiniPassthru(req, res) {
    try {
      const token = req.query.token;
      let event = {};
      if (req.method === "GET") {
        event = { CallSid: req.query.CallSid, CustomField: req.query.CustomField };
      } else {
        const contentType = String(req.headers["content-type"] || "");
        const raw = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : "";
        if (!contentType.includes("application/x-www-form-urlencoded")) return res.status(415).type("text/plain").send("");
        event = Object.fromEntries(new URLSearchParams(raw));
      }
      const result = await yazhini.processExotelPassthru(event, token);
      if (!result.accepted) return res.status(409).type("text/plain").send("");
      return res.status(200).type("text/plain").send("");
    } catch (error) {
      const statusCode = Number(error?.statusCode) || 500;
      if (statusCode >= 500) logger.error("ai.yazhini_passthru_failed", { requestId: req.requestId, error });
      return res.status(statusCode).type("text/plain").send("");
    }
  },
  async yazhiniToolCapture(req, res) {
    try {
      const credential = { header: req.headers["x-yazhini-tool-secret"], token: req.body?.toolToken };
      const result = await yazhini.captureToolOutcome(req.body, credential);
      return res.json({ success: true, data: result });
    } catch (error) { return sendControllerError(res, error); }
  },
  async yazhiniToolIdentityStatus(req, res) {
    try {
      const credential = { header: req.headers["x-yazhini-tool-secret"], token: req.body?.toolToken };
      const data = await yazhiniHr.getIdentityStatus(req.body?.callId, credential);
      return res.json({ success: true, data });
    } catch (error) { return sendControllerError(res, error); }
  },
  async yazhiniToolData(req, res) {
    try {
      const credential = { header: req.headers["x-yazhini-tool-secret"], token: req.body?.toolToken };
      const call = await yazhiniHr.getVerifiedCall(req.body?.callId, credential);
      const data = await yazhiniHr.getToolData(call, String(req.body?.action || "").trim().toLowerCase());
      return res.json({ success: true, data });
    } catch (error) { return sendControllerError(res, error); }
  },
  async yazhiniToolTicket(req, res) {
    try {
      const credential = { header: req.headers["x-yazhini-tool-secret"], token: req.body?.toolToken };
      const call = await yazhiniHr.getVerifiedCall(req.body?.callId, credential);
      const data = await yazhiniHr.createSupportTicket(call, req.body);
      return res.status(201).json({ success: true, data });
    } catch (error) { return sendControllerError(res, error); }
  },
  async yazhiniToolEscalation(req, res) {
    try {
      const credential = { header: req.headers["x-yazhini-tool-secret"], token: req.body?.toolToken };
      const call = await yazhiniHr.getVerifiedCall(req.body?.callId, credential);
      const data = await yazhiniHr.escalateToHr(call, req.body);
      return res.status(201).json({ success: true, data });
    } catch (error) { return sendControllerError(res, error); }
  },
  async yazhiniToolContext(req, res) {
    try {
      const credential = { header: req.headers["x-yazhini-tool-secret"], token: req.body?.toolToken };
      const result = await yazhini.getCallContext(req.body, credential);
      return res.json({ success: true, data: result });
    } catch (error) { return sendControllerError(res, error); }
  },
};
