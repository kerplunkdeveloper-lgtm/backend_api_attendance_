const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma } = require("./helpers/mockPrisma");

process.env.AI_ASSISTANT_ENABLED = "true";
process.env.OPENAI_API_KEY = "test-key";
process.env.OPENAI_MODEL = "gpt-4.1-mini";

const install = (path, exports) => { require.cache[path] = { id: path, filename: path, loaded: true, exports }; };

// In-memory stand-ins for the AI tables, so the real chat/confirm code runs end to end.
let store;
let tick = 0;
const later = () => new Date(Date.now() + (tick += 1));
const reset = () => { store = { conversations: new Map(), messages: [], audits: [], usage: [], monthTokens: 0 }; };
reset();

mockPrisma({
  aIConversation: {
    findFirst: async ({ where }) => {
      const row = store.conversations.get(where.id);
      return row && row.organizationId === where.organizationId && row.userId === where.userId && !row.deletedAt ? structuredClone(row) : null;
    },
    create: async ({ data }) => { const row = { id: `conv-${store.conversations.size + 1}`, context: null, deletedAt: null, ...data, updatedAt: later() }; store.conversations.set(row.id, row); return structuredClone(row); },
    update: async ({ where, data }) => { const row = store.conversations.get(where.id); Object.assign(row, data, { updatedAt: later() }); return structuredClone(row); },
    updateMany: async ({ where, data }) => {
      const row = store.conversations.get(where.id);
      if (!row || (where.updatedAt && row.updatedAt.getTime() !== new Date(where.updatedAt).getTime())) return { count: 0 };
      Object.assign(row, data, { updatedAt: later() });
      return { count: 1 };
    },
  },
  aIMessage: {
    create: async ({ data }) => { const row = { id: `msg-${store.messages.length + 1}`, createdAt: new Date(), ...data }; store.messages.push(row); return row; },
    findMany: async ({ where }) => store.messages.filter((row) => row.conversationId === where.conversationId).slice().reverse(),
    count: async () => 0,
  },
  aIToolAuditLog: { create: async ({ data }) => { store.audits.push(data); return data; } },
  aIUsageRecord: {
    aggregate: async () => ({ _sum: { inputTokens: store.monthTokens, outputTokens: 0, estimatedCost: 0 }, _count: { _all: 0 } }),
    create: async ({ data }) => { store.usage.push(data); return data; },
  },
  aIOrganizationSettings: { findUnique: async () => null },
  leaveType: { findMany: async () => [{ id: "lt-1", name: "Casual Leave", code: "CL", isPaid: true, daysAllowed: 12 }] },
});

const created = [];
install(require.resolve("../src/services/leave.service"), new Proxy({
  createLeaveRequest: async (...args) => { created.push(args); return { id: `leave-${created.length}` }; },
}, { get: (target, key) => target[key] || (async () => ({})) }));

// A scripted model: each call takes the next prepared response.
let turns = [];
let modelCalls = 0;
class FakeOpenAI {
  constructor() {
    this.responses = { create: async () => { modelCalls += 1; const next = turns.shift(); if (!next) throw new Error("unexpected model call"); return typeof next === "function" ? next() : next; } };
  }
}
install(require.resolve("openai"), FakeOpenAI);

const ai = require("../src/services/ai.service");

const user = { id: "user-1", role: "EMPLOYEE", organizationId: "org-1", organization: { timezone: "Asia/Kolkata", subscriptionPlan: "ENTERPRISE" }, employee: { id: "emp-1", employeeCode: "E1", firstName: "Asha", lastName: "R", departmentId: "dept-1" } };
const leaveCall = (extra = {}) => ({ output: [{ type: "function_call", call_id: `call-${Math.random()}`, name: "applyLeaveRequest", arguments: JSON.stringify({ leaveType: "CL", startDate: "2026-12-21", endDate: "2026-12-22", reason: "Family function", ...extra }) }], usage: { input_tokens: 100, output_tokens: 20 } });
const text = (value) => ({ output: [{ type: "message", content: [{ type: "output_text", text: value }] }], usage: { input_tokens: 150, output_tokens: 10 } });

async function prepareLeave() {
  turns = [leaveCall({ confirmation: "CONFIRM" }), text("Here is your leave request. Press Confirm to submit it.")];
  return ai.chat({ user, message: "Apply casual leave on 21 and 22 December for a family function" });
}

describe("AI confirm-before-write", () => {
  beforeEach(() => { reset(); created.length = 0; turns = []; modelCalls = 0; });

  it("never submits when the model itself sends confirmation CONFIRM", async () => {
    const result = await prepareLeave();

    assert.equal(created.length, 0, "the leave must not be created by the model");
    assert.ok(result.message.pendingAction?.token, "a Confirm button is offered");
    assert.equal(result.message.pendingAction.title, "Submit leave request");
    assert.ok(result.message.pendingAction.details.some((row) => row.label === "Leave type" && row.value === "Casual Leave"));
    assert.equal(store.usage[0].inputTokens, 250, "tokens from every model turn are counted");
    assert.equal(store.usage[0].outputTokens, 30);
  });

  it("submits once when the user presses Confirm, and refuses a second use of the token", async () => {
    const prepared = await prepareLeave();
    const { conversationId } = prepared;
    const { token } = prepared.message.pendingAction;

    const done = await ai.executeAction(user, { conversationId, token });
    assert.equal(created.length, 1);
    assert.equal(done.message.actionResult.status, "DONE");
    assert.match(done.message.content, /^Done/);

    await assert.rejects(() => ai.executeAction(user, { conversationId, token }), (error) => error.statusCode === 409);
    assert.equal(created.length, 1);
  });

  it("treats a typed CONFIRM as the user's confirmation without calling the model", async () => {
    const prepared = await prepareLeave();
    const callsBefore = modelCalls;

    const done = await ai.chat({ user, conversationId: prepared.conversationId, message: "CONFIRM" });

    assert.equal(created.length, 1);
    assert.equal(modelCalls, callsBefore);
    assert.equal(done.message.actionResult.status, "DONE");
  });

  it("cancels without submitting, and a cancelled token cannot be confirmed", async () => {
    const prepared = await prepareLeave();
    const { conversationId } = prepared;
    const { token } = prepared.message.pendingAction;

    const cancelled = await ai.cancelAction(user, { conversationId, token });
    assert.equal(cancelled.message.actionResult.status, "CANCELLED");
    await assert.rejects(() => ai.executeAction(user, { conversationId, token }), (error) => error.statusCode === 409);
    assert.equal(created.length, 0);
  });

  it("does not submit an expired confirmation", async () => {
    const prepared = await prepareLeave();
    const row = store.conversations.get(prepared.conversationId);
    row.context.pendingActions[0].expiresAt = new Date(Date.now() - 1000).toISOString();

    const result = await ai.executeAction(user, { conversationId: prepared.conversationId, token: prepared.message.pendingAction.token });
    assert.equal(result.message.actionResult.status, "EXPIRED");
    assert.match(result.message.content, /nothing was submitted/);
    assert.equal(created.length, 0);
  });

  it("does not reopen a confirmation that was used while another answer was being written", async () => {
    const prepared = await prepareLeave();
    const { conversationId } = prepared;
    const { token } = prepared.message.pendingAction;
    // While the model works on the next question, the user presses Confirm on the earlier request.
    turns = [async () => { await ai.executeAction(user, { conversationId, token }); return text("Your leave balance is 4 days."); }];

    await ai.chat({ user, conversationId, message: "And how much leave do I have left after that?" });

    assert.equal(created.length, 1);
    await assert.rejects(() => ai.executeAction(user, { conversationId, token }), (error) => error.statusCode === 409);
    assert.equal(created.length, 1);
  });

  it("will not confirm another user's action", async () => {
    const prepared = await prepareLeave();
    const intruder = { ...user, id: "user-2" };

    await assert.rejects(() => ai.executeAction(intruder, { conversationId: prepared.conversationId, token: prepared.message.pendingAction.token }), (error) => error.statusCode === 404);
    assert.equal(created.length, 0);
  });

  it("refuses a question over the monthly token limit before storing it", async () => {
    store.monthTokens = 10_000_000;

    await assert.rejects(() => ai.chat({ user, message: "Explain my salary deductions for November" }), (error) => error.statusCode === 429 && error.code === "AI_MONTHLY_LIMIT_REACHED");
    assert.equal(store.messages.length, 0);
    assert.equal(modelCalls, 0);
  });
});
