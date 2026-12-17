const service = require("../services/ai.service");
const { sendControllerError, isUnexpectedServerError } = require("../utils/controllerError");
const logger = require("../utils/logger");
const wrap = (fn) => async (req, res) => { try { return res.json({ success: true, data: await fn(req) }); } catch (e) { return sendControllerError(res, e); } };
const chatInput = (req) => ({ user: req.user, conversationId: req.body.conversationId, message: req.body.message, selectedEmployeeId: req.body.selectedEmployeeId, pageContext: req.body.pageContext });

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
};
