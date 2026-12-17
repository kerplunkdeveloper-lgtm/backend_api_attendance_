/**
 * Morning exception briefing for managers, HR and company admins.
 *
 * Runs inside the notification scheduler tick (leader-only). Once a day, from
 * AI_DAILY_BRIEFING_TIME (default 09:30) in each organization's own timezone,
 * every reviewer whose scope has exceptions gets one in-app notification. It
 * reuses the verified exception queue and makes no AI model call, so it costs
 * no tokens. Turn it off with AI_DAILY_BRIEFING_ENABLED=false.
 */
const prisma = require("../config/database");
const notificationDelivery = require("./notification-delivery.service");
const { DEFAULT_TIMEZONE, getLocalDateOnly, getLocalMidnightInstant, getLocalMinutesOfDay, parseTimeToMinutes } = require("../utils/datetime");

const BRIEFING_TITLE = "Daily exception briefing";
const BRIEFING_ROLES = ["MANAGER", "HR", "COMPANY_ADMIN"];
const SEND_WINDOW_MINUTES = 180;
const doneToday = new Set();

const briefingMinutes = () => {
  const minutes = parseTimeToMinutes(String(process.env.AI_DAILY_BRIEFING_TIME || "09:30"));
  return Number.isInteger(minutes) ? minutes : 570;
};

function briefingMessage(briefing) {
  const counts = briefing.counts || {};
  const parts = [
    counts.missingPunches ? `${counts.missingPunches} missing punch-out(s)` : null,
    counts.lateArrivals ? `${counts.lateArrivals} late arrival(s)` : null,
    counts.pendingCorrections ? `${counts.pendingCorrections} correction(s) to review` : null,
    counts.securityReviews ? `${counts.securityReviews} security review(s)` : null,
  ].filter(Boolean);
  return `${counts.total} item(s) need attention today: ${parts.join(", ")}. Open the AI Assistant and ask for "today's exception briefing" for details.`;
}

async function sendDailyBriefings(now = new Date()) {
  if (String(process.env.AI_ASSISTANT_ENABLED).toLowerCase() !== "true") return null;
  if (String(process.env.AI_DAILY_BRIEFING_ENABLED || "true").toLowerCase() === "false") return null;
  // Required lazily: ai.service pulls in many services and must not load during scheduler start-up.
  const { getDailyExceptionBriefing } = require("./ai.service");
  const target = briefingMinutes();
  const organizations = await prisma.organization.findMany({
    where: { deletedAt: null, subscriptionPlan: "ENTERPRISE", subscriptionStatus: { in: ["ACTIVE", "TRIALING"] } },
    select: { id: true, timezone: true, subscriptionPlan: true, aiSettings: { select: { enabled: true } } },
  });
  let sent = 0;
  for (const organization of organizations) {
    const timezone = organization.timezone || DEFAULT_TIMEZONE;
    const localDay = getLocalDateOnly(now, timezone).toISOString().slice(0, 10);
    const key = `${organization.id}:${localDay}`;
    if (doneToday.has(key)) continue;
    const minutes = getLocalMinutesOfDay(now, timezone);
    if (minutes < target || minutes > target + SEND_WINDOW_MINUTES) continue;
    if (organization.aiSettings && organization.aiSettings.enabled === false) { doneToday.add(key); continue; }
    try {
      const since = getLocalMidnightInstant(getLocalDateOnly(now, timezone), timezone);
      const [users, already] = await Promise.all([
        prisma.user.findMany({ where: { organizationId: organization.id, isActive: true, role: { in: BRIEFING_ROLES } }, select: { id: true, role: true, organizationId: true, employee: { select: { id: true, employeeCode: true, firstName: true, lastName: true, departmentId: true } } } }),
        prisma.notification.findMany({ where: { organizationId: organization.id, title: BRIEFING_TITLE, createdAt: { gte: since } }, select: { userId: true } }),
      ]);
      const notified = new Set(already.map((row) => row.userId));
      const data = [];
      for (const user of users) {
        if (notified.has(user.id)) continue;
        if (user.role === "MANAGER" && !user.employee?.departmentId) continue;
        try {
          const briefing = await getDailyExceptionBriefing({ ...user, organization });
          if (briefing.counts?.total) data.push({ organizationId: organization.id, userId: user.id, title: BRIEFING_TITLE, message: briefingMessage(briefing), type: "SYSTEM" });
        } catch (error) {
          console.warn(`[AIBriefing] Skipped one user in ${organization.id}: ${error.message}`);
        }
      }
      if (data.length) await notificationDelivery.createMany({ data });
      sent += data.length;
      doneToday.add(key);
    } catch (error) {
      console.error(`[AIBriefing] Organization ${organization.id} failed: ${error.message}`);
    }
  }
  if (doneToday.size > 5000) doneToday.clear();
  if (sent) console.log(`[AIBriefing] Sent ${sent} daily exception briefing(s)`);
  return { sent };
}

module.exports = { sendDailyBriefings, briefingMessage, BRIEFING_TITLE };
