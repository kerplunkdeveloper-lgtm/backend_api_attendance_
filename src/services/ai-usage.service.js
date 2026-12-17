/**
 * AI usage limits, cost estimates and the admin overview.
 *
 * Limits (all optional, env-configurable):
 * - AI_ORG_MONTHLY_TOKEN_LIMIT: input + output tokens per organization per calendar month (default 5,000,000; 0 = no limit).
 * - AI_USER_DAILY_MESSAGE_LIMIT: questions per user per UTC day (default 150; 0 = no limit).
 * - AIOrganizationSettings.monthlyBudget: estimated spend cap per organization per month, set by a company admin.
 * - AIOrganizationSettings.enabled = false switches the assistant off for one organization.
 */
const prisma = require("../config/database");

const fail = (message, statusCode, code) => Object.assign(new Error(message), { statusCode, code, expose: true });
const envNumber = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};
const limits = () => ({
  monthlyTokenLimit: envNumber("AI_ORG_MONTHLY_TOKEN_LIMIT", 5_000_000),
  dailyMessageLimit: envNumber("AI_USER_DAILY_MESSAGE_LIMIT", 150),
  // Default prices are per million tokens for the default model; override them when the model changes.
  inputCostPerMillion: envNumber("AI_INPUT_COST_PER_MILLION", 0.25),
  outputCostPerMillion: envNumber("AI_OUTPUT_COST_PER_MILLION", 2),
});
const monthStart = (now = new Date()) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
const dayStart = (now = new Date()) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
const num = (value) => Number(value?.toJSON ? value.toJSON() : value || 0);

function estimateCost(inputTokens, outputTokens) {
  const { inputCostPerMillion, outputCostPerMillion } = limits();
  return Math.round(((inputTokens * inputCostPerMillion + outputTokens * outputCostPerMillion) / 1_000_000) * 1_000_000) / 1_000_000;
}

async function getSettings(organizationId) {
  return prisma.aIOrganizationSettings.findUnique({ where: { organizationId } }).catch(() => null);
}

async function monthUsage(organizationId, now = new Date()) {
  const sum = await prisma.aIUsageRecord.aggregate({ where: { organizationId, createdAt: { gte: monthStart(now) } }, _sum: { inputTokens: true, outputTokens: true, estimatedCost: true }, _count: { _all: true } }).catch(() => null);
  const inputTokens = sum?._sum?.inputTokens || 0;
  const outputTokens = sum?._sum?.outputTokens || 0;
  return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, estimatedCost: num(sum?._sum?.estimatedCost), requests: sum?._count?._all || 0 };
}

/** Throws a clear 403/429 before any model call when a limit is reached. */
async function assertWithinUsageLimits(user, now = new Date()) {
  const settings = await getSettings(user.organizationId);
  if (settings && settings.enabled === false) throw fail("The AI Assistant is switched off for your organization. A company admin can turn it back on.", 403, "AI_DISABLED_FOR_ORGANIZATION");
  const { monthlyTokenLimit, dailyMessageLimit } = limits();
  const [usage, todayMessages] = await Promise.all([
    monthUsage(user.organizationId, now),
    dailyMessageLimit ? prisma.aIMessage.count({ where: { organizationId: user.organizationId, role: "user", createdAt: { gte: dayStart(now) }, conversation: { userId: user.id } } }).catch(() => 0) : 0,
  ]);
  const budget = settings?.monthlyBudget == null ? null : num(settings.monthlyBudget);
  if (budget !== null && budget > 0 && usage.estimatedCost >= budget) throw fail("Your organization has reached its monthly AI budget. A company admin can raise it in AI Assistant insights.", 429, "AI_MONTHLY_BUDGET_REACHED");
  if (monthlyTokenLimit && usage.totalTokens >= monthlyTokenLimit) throw fail("Your organization has reached its monthly AI usage limit. It resets on the 1st of next month.", 429, "AI_MONTHLY_LIMIT_REACHED");
  if (dailyMessageLimit && todayMessages >= dailyMessageLimit) throw fail(`You have reached today's limit of ${dailyMessageLimit} AI questions. It resets at midnight UTC.`, 429, "AI_DAILY_LIMIT_REACHED");
  return { usage, budget, todayMessages };
}

async function recordUsage({ user, conversationId, model, inputTokens, outputTokens }) {
  if (!inputTokens && !outputTokens) return null;
  return prisma.aIUsageRecord.create({ data: { organizationId: user.organizationId, userId: user.id, conversationId, model, inputTokens, outputTokens, estimatedCost: estimateCost(inputTokens, outputTokens) } }).catch(() => null);
}

const OVERVIEW_ROLES = ["HR", "COMPANY_ADMIN", "SUPER_ADMIN"];
const SETTINGS_ROLES = ["COMPANY_ADMIN", "SUPER_ADMIN"];

async function adminOverview(user, now = new Date()) {
  if (!OVERVIEW_ROLES.includes(user.role)) throw fail("Only HR and administrators can view AI insights.", 403);
  const organizationId = user.organizationId;
  const since = monthStart(now);
  const [settings, usage, byUser, tools, failures, feedbackCounts, downVotes] = await Promise.all([
    getSettings(organizationId),
    monthUsage(organizationId, now),
    prisma.aIUsageRecord.groupBy({ by: ["userId"], where: { organizationId, createdAt: { gte: since } }, _sum: { inputTokens: true, outputTokens: true }, _count: { _all: true } }).catch(() => []),
    prisma.aIToolAuditLog.groupBy({ by: ["toolName", "success"], where: { organizationId, createdAt: { gte: since } }, _count: { _all: true } }).catch(() => []),
    prisma.aIToolAuditLog.findMany({ where: { organizationId, success: false, createdAt: { gte: since } }, orderBy: { createdAt: "desc" }, take: 20, select: { id: true, toolName: true, createdAt: true, user: { select: { email: true, employee: { select: { firstName: true, lastName: true } } } } } }).catch(() => []),
    prisma.aIMessage.groupBy({ by: ["feedback"], where: { organizationId, role: "assistant", feedback: { not: null }, createdAt: { gte: since } }, _count: { _all: true } }).catch(() => []),
    prisma.aIMessage.findMany({ where: { organizationId, role: "assistant", feedback: "DOWN" }, orderBy: { feedbackAt: "desc" }, take: 20, select: { id: true, conversationId: true, content: true, feedbackNote: true, feedbackAt: true, createdAt: true } }).catch(() => []),
  ]);

  // Pair every down-voted answer with the question that produced it.
  const questions = await Promise.all(downVotes.map((answer) => prisma.aIMessage.findFirst({ where: { conversationId: answer.conversationId, role: "user", createdAt: { lte: answer.createdAt } }, orderBy: { createdAt: "desc" }, select: { content: true } }).catch(() => null)));
  const users = byUser.length ? await prisma.user.findMany({ where: { id: { in: byUser.map((row) => row.userId) }, organizationId }, select: { id: true, email: true, role: true, employee: { select: { firstName: true, lastName: true } } } }).catch(() => []) : [];
  const userById = new Map(users.map((row) => [row.id, row]));
  const display = (row) => row ? (`${row.employee?.firstName || ""} ${row.employee?.lastName || ""}`.trim() || row.email) : "Unknown user";

  const toolMap = new Map();
  for (const row of tools) {
    const item = toolMap.get(row.toolName) || { tool: row.toolName, success: 0, failed: 0 };
    if (row.success) item.success += row._count._all; else item.failed += row._count._all;
    toolMap.set(row.toolName, item);
  }
  const feedback = { up: 0, down: 0 };
  for (const row of feedbackCounts) {
    if (row.feedback === "UP") feedback.up = row._count._all;
    if (row.feedback === "DOWN") feedback.down = row._count._all;
  }
  const configured = limits();
  return {
    period: { from: since.toISOString().slice(0, 10), to: now.toISOString().slice(0, 10) },
    settings: { enabled: settings ? settings.enabled !== false : true, monthlyBudget: settings?.monthlyBudget == null ? null : num(settings.monthlyBudget), canEdit: SETTINGS_ROLES.includes(user.role) },
    limits: { monthlyTokenLimit: configured.monthlyTokenLimit || null, dailyMessageLimit: configured.dailyMessageLimit || null },
    usage: { ...usage, activeUsers: byUser.length, tokenLimitUsedPercent: configured.monthlyTokenLimit ? Math.round((usage.totalTokens / configured.monthlyTokenLimit) * 1000) / 10 : null },
    topUsers: byUser.map((row) => ({ user: display(userById.get(row.userId)), role: userById.get(row.userId)?.role || null, requests: row._count._all, tokens: (row._sum.inputTokens || 0) + (row._sum.outputTokens || 0) })).sort((a, b) => b.tokens - a.tokens).slice(0, 10),
    tools: [...toolMap.values()].sort((a, b) => (b.failed - a.failed) || (b.success - a.success)),
    recentFailures: failures.map((row) => ({ id: row.id, tool: row.toolName, at: row.createdAt, user: display(row.user) })),
    feedback,
    downVoted: downVotes.map((answer, index) => ({ id: answer.id, question: questions[index]?.content || null, answer: answer.content.slice(0, 600), note: answer.feedbackNote || null, at: answer.feedbackAt || answer.createdAt })),
  };
}

async function updateSettings(user, body = {}) {
  if (!SETTINGS_ROLES.includes(user.role)) throw fail("Only company admins can change AI settings.", 403);
  const data = {};
  if (body.enabled !== undefined) data.enabled = body.enabled === true;
  if (body.monthlyBudget !== undefined) {
    if (body.monthlyBudget === null || body.monthlyBudget === "") data.monthlyBudget = null;
    else {
      const budget = Number(body.monthlyBudget);
      if (!Number.isFinite(budget) || budget < 0 || budget > 1_000_000) throw fail("Monthly budget must be a number from 0 to 1,000,000.", 400);
      data.monthlyBudget = budget;
    }
  }
  if (!Object.keys(data).length) throw fail("Nothing to update.", 400);
  const row = await prisma.aIOrganizationSettings.upsert({ where: { organizationId: user.organizationId }, create: { organizationId: user.organizationId, ...data }, update: data });
  return { enabled: row.enabled !== false, monthlyBudget: row.monthlyBudget == null ? null : num(row.monthlyBudget) };
}

module.exports = { assertWithinUsageLimits, recordUsage, estimateCost, adminOverview, updateSettings, limits };
