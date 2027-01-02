require("dotenv").config();
const {
  DEFAULT_PRODUCTION_FRONTEND_URL,
  LEGACY_PRODUCTION_FRONTEND_URL,
  validateEnvironment,
} = require("./config/environment");
validateEnvironment();
const express = require("express");
const cors = require("cors");
const cookieParser = require("cookie-parser");
const helmet = require("helmet");
const compression = require("compression");
const morgan = require("morgan");
const { isConfigured: cloudinaryConfigured } = require("./config/cloudinary");
const { pingRedis } = require("./config/redis");

const storageProvider = String(process.env.STORAGE_PROVIDER || "s3").toLowerCase();
const storageConfigured = storageProvider === "s3"
  ? Boolean(process.env.S3_BUCKET_NAME || process.env.AWS_S3_BUCKET)
  : cloudinaryConfigured;

const authRoutes = require("./routes/auth.routes");
const departmentRoutes = require("./routes/department.routes");
const orgChartRoutes = require("./routes/org-chart.routes");
const branchRoutes = require("./routes/branch.routes");
const employeeRoutes = require("./routes/employee.routes");
const shiftRoutes = require("./routes/shift.routes");
const attendanceRoutes = require("./routes/attendance.routes");
const correctionRoutes = require("./routes/correction.routes");
const dayOffWorkRoutes = require("./routes/dayoff-work.routes");
const shootRequestRoutes = require("./routes/shoot-request.routes");
const shootSettlementRoutes = require("./routes/shoot-settlement.routes");
const leaveRoutes = require("./routes/leave.routes");
const workFromHomeRoutes = require("./routes/work-from-home.routes");
const permissionRoutes = require("./routes/permission.routes");
const companyLeaveRoutes = require("./routes/company-leave.routes");
const payrollRoutes = require("./routes/payroll.routes");
const reportRoutes = require("./routes/report.routes");
const notificationRoutes = require("./routes/notification.routes");
const deviceRoutes = require("./routes/device.routes");
const auditRoutes = require("./routes/audit.routes");
const holidayRoutes = require("./routes/holiday.routes");
const onboardingRoutes = require("./routes/onboarding.routes");
const uploadRoutes = require("./routes/upload.routes");
const expenseRoutes = require("./routes/expense.routes");
const policyRoutes = require("./routes/policy.routes");
const compOffRoutes = require("./routes/compoff.routes");
const overtimeRoutes = require("./routes/overtime.routes");
const overtimeAllocationRoutes = require("./routes/overtime-allocation.routes");
const shiftOverrideRoutes = require("./routes/shiftoverride.routes");
const offboardingRoutes = require("./routes/offboarding.routes");
const assetRoutes = require("./routes/asset.routes");
const billingRoutes = require("./routes/billing.routes");
const billingAdminRoutes = require("./routes/billing-admin.routes");
const platformAdminRoutes = require("./routes/platform-admin.routes");
const chatRoutes = require("./routes/chat.routes");
const aiRoutes = require("./routes/ai.routes");
const aiController = require("./controllers/ai.controller");
const asyncJobRoutes = require("./routes/async-job.routes");
const analyticsRoutes = require("./routes/analytics.routes");
const integrationRoutes = require("./routes/integration.routes");
const biometricRoutes = require("./routes/biometric.routes");
const orgRoutes = require("./routes/org.routes");
const companyRequestRoutes = require("./routes/company-request.routes");
const loanRoutes = require("./routes/loan.routes");
const announcementRoutes = require("./routes/announcement.routes");
const appraisalRoutes = require("./routes/appraisal.routes");
const travelAllowanceRoutes = require("./routes/travel-allowance.routes");
const apikeyRoutes = require("./routes/apikey.routes");
const webhookRoutes = require("./routes/webhook.routes");
const supportRoutes = require("./routes/support.routes");
const billingWebhookRoutes = require("./routes/billing.webhook.routes");
const emailAssetRoutes = require("./routes/email-assets.routes");
const { apiRateLimiter } = require("./middleware/rateLimiter.middleware");
const { auditLogger } = require("./middleware/audit.middleware");
const { errorHandler } = require("./middleware/errorHandler.middleware");
const {
  rejectUnsafePayload,
  requestContext,
} = require("./middleware/requestSecurity.middleware");

const app = express();const API_ROUTE_GROUPS = [
  ["auth", "/api/auth"], ["departments", "/api/departments"], ["org-chart", "/api/org-chart"], ["branches", "/api/branches"], ["employees", "/api/employees"], ["shifts", "/api/shifts"], ["attendance", "/api/attendance"], ["corrections", "/api/attendance/corrections"], ["day-off-work", "/api/attendance/day-off-work"], ["shoot-requests", "/api/attendance/shoot-requests"], ["leaves", "/api/leaves"], ["work-from-home", "/api/work-from-home"], ["permissions", "/api/permissions"], ["company-leaves", "/api/company-leaves"], ["payroll", "/api/payroll"], ["reports", "/api/reports"], ["analytics", "/api/analytics"], ["jobs", "/api/jobs"], ["notifications", "/api/notifications"], ["devices", "/api/devices"], ["audit-logs", "/api/audit-logs"], ["holidays", "/api/holidays"], ["onboarding", "/api/onboarding"], ["upload", "/api/upload"], ["expenses", "/api/expenses"], ["policy", "/api/policy"], ["travel-allowances", "/api/travel-allowances"], ["compoff", "/api/compoff"], ["overtime", "/api/overtime"], ["shift-overrides", "/api/shift-overrides"], ["offboarding", "/api/offboarding"], ["assets", "/api/assets"], ["billing", "/api/billing"], ["admin-billing", "/api/admin/billing"], ["platform-admin", "/api/admin/platform"], ["chat", "/api/chat"], ["ai", "/api/ai"], ["biometric", "/api/biometric"], ["organization", "/api/organization"], ["loans", "/api/loans"], ["announcements", "/api/announcements"], ["appraisals", "/api/appraisals"], ["api-keys", "/api/api-keys"], ["webhooks", "/api/webhooks"], ["support", "/api/support"], ["integrations", "/api/integrations"],
];


const isProduction = process.env.NODE_ENV === "production";

// Railway terminates TLS one hop in front of Express. Trusting exactly that
// hop makes req.ip reflect the real client address without trusting arbitrary
// forwarding chains supplied by callers.
if (isProduction) {
  app.set("trust proxy", 1);
}

// Extra origins can be supplied as a comma-separated list without a redeploy.
const configuredOrigins = (process.env.CORS_ALLOWED_ORIGINS || "")
  .split(",")
  .map((o) => o.trim().replace(/\/$/, ""))
  .filter(Boolean);

const allowedOrigins = [
  DEFAULT_PRODUCTION_FRONTEND_URL,
  LEGACY_PRODUCTION_FRONTEND_URL,
  String(process.env.FRONTEND_URL || "").trim().replace(/\/$/, ""),
  ...configuredOrigins,
].filter(Boolean);

if (!isProduction) {
  allowedOrigins.push(
    "http://localhost:3000",
    "http://localhost:3001",
    "http://localhost:5173",
    "http://localhost:8081",
    "http://127.0.0.1:8081",
  );
}

app.use(helmet());
// JSON lists (employees, attendance, reports) compress 5-10x, which matters
// most on the slow, remote hop between the browser and the API.
app.use(compression({ threshold: 1024 }));
app.use(requestContext);
app.use(
  cors({
    origin: (origin, callback) => {
      // Same-origin and non-browser clients (mobile, curl) send no Origin.
      if (!origin) return callback(null, true);
      if (allowedOrigins.includes(origin)) return callback(null, true);

      // Local/LAN origins are convenient during development, but must not
      // bypass the explicit credentialed-origin allowlist in production.
      const isLocalOrLan = /^https?:\/\/(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+)(:\d+)?$/.test(origin);
      if (!isProduction && isLocalOrLan) return callback(null, true);

      // Outside production any origin is allowed so local tooling and LAN
      // devices can reach the API. In production the allowlist is exact:
      // wildcard suffixes like *.netlify.app let anyone host a credentialed
      // page against this API.
      if (!isProduction) return callback(null, true);

      const error = new Error("Not allowed by CORS");
      error.statusCode = 403;
      return callback(error);
    },
    credentials: true,
    allowedHeaders: ["Content-Type", "Authorization", "x-client-platform", "x-device-id"],
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  })
);
app.use(cookieParser());
app.use("/api/billing/webhook", express.raw({ type: "application/json" }), billingWebhookRoutes);
app.use("/billing/webhook", express.raw({ type: "application/json" }), billingWebhookRoutes);
// Exotel may send URL-encoded or multipart status callbacks; retain raw bytes for strict parsing.
app.post("/api/ai/yazhini/provider-webhook", apiRateLimiter, express.raw({ type: "*/*", limit: "1mb" }), aiController.yazhiniWebhook);
// Optional live-call SID bridge. Configure a Flow Passthru before Voicebot and
// use POST form encoding so CallSid + CustomField bind before Session Start.
app.get("/api/ai/yazhini/provider-passthru", apiRateLimiter, aiController.yazhiniPassthru);
app.post("/api/ai/yazhini/provider-passthru", apiRateLimiter, express.raw({ type: "*/*", limit: "1mb" }), aiController.yazhiniPassthru);
app.set("json replacer", require("./utils/hideReleasedEmail").hideReleasedEmail);
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));
app.use(rejectUnsafePayload);
const slowApiThresholdMs = Math.max(100, Number(process.env.SLOW_API_THRESHOLD_MS) || 1000);
app.use(
  morgan((tokens, req, res) => {
    const responseTimeMs = Number(tokens["response-time"](req, res));
    const entry = {
      timestamp: new Date().toISOString(),
      requestId: req.requestId,
      method: tokens.method(req, res),
      path: String(tokens.url(req, res)).split("?")[0],
      status: Number(tokens.status(req, res)),
      responseTimeMs,
      slow: responseTimeMs >= slowApiThresholdMs,
      contentLength: Number(tokens.res(req, res, "content-length")) || 0,
      remoteAddress: tokens["remote-addr"](req, res),
    };
    if (entry.slow) console.warn("[SlowAPI]", JSON.stringify({ ...entry, thresholdMs: slowApiThresholdMs }));
    return JSON.stringify(entry);
  },
  ),
);
// Email images are fetched by mail apps and their proxies: no session, cached, signed per file.
app.use("/api/public/email-assets", emailAssetRoutes);
app.use(apiRateLimiter);
app.post("/api/ai/yazhini/session-start", aiController.yazhiniSessionStart);
app.post("/api/ai/yazhini/session-end", aiController.yazhiniSessionEnd);
app.post("/api/ai/yazhini/session-start-diagnostic", aiController.yazhiniSessionStartDiagnostic);
app.post("/api/ai/yazhini/tool-context", aiController.yazhiniToolContext);
app.post("/api/ai/yazhini/tool-identity-status", aiController.yazhiniToolIdentityStatus);
app.post("/api/ai/yazhini/tool-data", aiController.yazhiniToolData);
app.post("/api/ai/yazhini/tool-ticket", aiController.yazhiniToolTicket);
app.post("/api/ai/yazhini/tool-escalation", aiController.yazhiniToolEscalation);
app.post("/api/ai/yazhini/tool-outcome", aiController.yazhiniToolCapture);
app.use(auditLogger);
app.use("/api/auth", authRoutes);
app.use("/api/departments", departmentRoutes);
app.use("/api/org-chart", orgChartRoutes);
app.use("/api/branches", branchRoutes);
app.use("/api/employees", employeeRoutes);
app.use("/api/shifts", shiftRoutes);
app.use("/api/attendance/corrections", correctionRoutes);
app.use("/api/attendance/regularization", correctionRoutes);
app.use("/api/attendance/regularizations", correctionRoutes);
app.use("/api/corrections", correctionRoutes);
app.use("/api/attendance/day-off-work", dayOffWorkRoutes);
app.use("/api/attendance/shoot-requests", shootRequestRoutes);
app.use("/api/attendance/shoot-settlements", shootSettlementRoutes);
app.use("/api/attendance", attendanceRoutes);
app.use("/api/leaves", leaveRoutes);
app.use("/api/work-from-home", workFromHomeRoutes);
app.use("/api/permissions", permissionRoutes);
app.use("/api/company-leaves", companyLeaveRoutes);
app.use("/api/payroll", payrollRoutes);
app.use("/api/reports", reportRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/devices", deviceRoutes);
app.use("/api/audit-logs", auditRoutes);
app.use("/api/holidays", holidayRoutes);
app.use("/api/onboarding", onboardingRoutes);
app.use("/api/upload", uploadRoutes);
app.use("/api/expenses", expenseRoutes);
app.use("/api/policy", policyRoutes);
app.use("/api/travel-allowances", travelAllowanceRoutes);
app.use("/api/compoff", compOffRoutes);
app.use("/api/overtime", overtimeRoutes);
app.use("/api/overtime-allocations", overtimeAllocationRoutes);
app.use("/api/shift-overrides", shiftOverrideRoutes);
app.use("/api/offboarding", offboardingRoutes);
app.use("/api/assets", assetRoutes);
app.use("/api/billing", billingRoutes);
app.use("/api/admin/billing", billingAdminRoutes);
app.use("/api/admin/platform", platformAdminRoutes);
app.use("/api/chat", chatRoutes);
app.use("/api/ai", aiRoutes);
app.use("/api/jobs", asyncJobRoutes);
app.use("/api/analytics", analyticsRoutes);
app.use("/api/integrations", integrationRoutes);
app.use("/api/biometric", biometricRoutes);
app.use("/api/organization", orgRoutes);
app.use("/api/loans", loanRoutes);
app.use("/api/company-requests", companyRequestRoutes);
app.use("/api/announcements", announcementRoutes);
app.use("/api/appraisals", appraisalRoutes);
app.use("/api/api-keys", apikeyRoutes);
app.use("/api/webhooks", webhookRoutes);
app.use("/api/support", supportRoutes);
app.use("/offboarding", offboardingRoutes);
app.use("/assets", assetRoutes);
app.use("/auth", authRoutes);
app.use("/departments", departmentRoutes);
app.use("/org-chart", orgChartRoutes);
app.use("/branches", branchRoutes);
app.use("/employees", employeeRoutes);
app.use("/shifts", shiftRoutes);
app.use("/attendance/corrections", correctionRoutes);
app.use("/attendance/regularization", correctionRoutes);
app.use("/attendance/regularizations", correctionRoutes);
app.use("/corrections", correctionRoutes);
app.use("/attendance", attendanceRoutes);
// Alpha's reverse proxy forwards requests after stripping the /api prefix.
// Keep the feature routers mounted at both their canonical API paths and the
// legacy /attendance paths used by older browser bundles.
app.use("/attendance/day-off-work", dayOffWorkRoutes);
app.use("/attendance/shoot-requests", shootRequestRoutes);
app.use("/attendance/shoot-settlements", shootSettlementRoutes);
app.use("/attendance/permissions", permissionRoutes);
app.use("/attendance/company-leaves", companyLeaveRoutes);
app.use("/permissions", permissionRoutes);
app.use("/company-leaves", companyLeaveRoutes);
app.use("/leaves", leaveRoutes);
app.use("/work-from-home", workFromHomeRoutes);
app.use("/payroll", payrollRoutes);
// Some live reverse proxies strip the /api prefix before forwarding. Keep the
// async job routes available at the stripped path so queued payroll polling
// works for both proxy modes.
app.use("/jobs", asyncJobRoutes);
app.use("/reports", reportRoutes);
app.use("/analytics", analyticsRoutes);
app.use("/notifications", notificationRoutes);
app.use("/devices", deviceRoutes);
app.use("/audit-logs", auditRoutes);
app.use("/holidays", holidayRoutes);
app.use("/onboarding", onboardingRoutes);
app.use("/upload", uploadRoutes);
app.use("/expenses", expenseRoutes);
app.use("/policy", policyRoutes);
app.use("/travel-allowances", travelAllowanceRoutes);
app.use("/compoff", compOffRoutes);
app.use("/overtime", overtimeRoutes);
app.use("/overtime-allocations", overtimeAllocationRoutes);
app.use("/shift-overrides", shiftOverrideRoutes);
app.use("/billing", billingRoutes);
// Backward-compatible alias for platform-owner clients that omit the /api prefix.
// The frontend/API contract uses /api/admin/billing, but older deployments call
// /admin/billing directly and otherwise receive Cannot GET /admin/billing/offers.
app.use("/admin/billing", billingAdminRoutes);
// Backward-compatible alias for older platform-owner clients that omitted the
// /api prefix. Keep the same authentication, role, and 2FA guards.
app.use("/admin/platform", platformAdminRoutes);
app.use("/chat", chatRoutes);
app.use("/ai", aiRoutes);
app.use("/biometric", biometricRoutes);
app.use("/organization", orgRoutes);
app.use("/loans", loanRoutes);
app.use("/company-requests", companyRequestRoutes);
app.use("/announcements", announcementRoutes);
app.use("/appraisals", appraisalRoutes);
app.use("/api-keys", apikeyRoutes);
app.use("/webhooks", webhookRoutes);
app.use("/support", supportRoutes);
app.get(["/", "/api"], (req, res) => {
  res.json({
    success: true,
    message: "Clocked Workforce Backend API is running",
    endpoints: {
      health: "/api/health",
      auth: "/api/auth",
      departments: "/api/departments",
      branches: "/api/branches",
      employees: "/api/employees",
      shifts: "/api/shifts",
      attendance: "/api/attendance",
      corrections: "/api/attendance/corrections",
      leaves: "/api/leaves",
      payroll: "/api/payroll",
      billing: "/api/billing",
      chat: "/api/chat",
      biometric: "/api/biometric",
    },
  });
});

app.get(["/health", "/api/health"], (req, res) => {
  res.json({
    success: true,
    message: "Attendance API is running",
    services: { storage: storageConfigured ? storageProvider : "not_configured" },
    endpointAudit: { url: "/api/health/endpoints", registeredRouteGroups: API_ROUTE_GROUPS.length },
  });
});
// Read-only API inventory. State-changing routes are not executed by health checks.
app.get(["/health/endpoints", "/api/health/endpoints"], async (req, res) => {
  const startedAt = Date.now();
  let database = "connected";
  try {
    const prismaInstance = require("./config/database");
    await prismaInstance.$queryRaw`SELECT 1`;
  } catch (error) {
    database = "error";
  }
  const routeGroups = API_ROUTE_GROUPS.map(([name, basePath]) => ({ name, basePath, status: "registered", probe: "not_run" }));
  const healthy = database === "connected";
  res.status(healthy ? 200 : 503).json({
    success: healthy,
    message: healthy ? "API route inventory is healthy" : "API route inventory found a database readiness problem",
    checkedAt: new Date().toISOString(), durationMs: Date.now() - startedAt,
    services: { api: "running", database, storage: storageConfigured ? storageProvider : "not_configured" },
    summary: { registeredRouteGroups: routeGroups.length, registered: routeGroups.length, failed: 0, limitation: "State-changing endpoints require contract-specific credentials and payloads." },
    routes: routeGroups,
  });
});
const databaseHealthcheckTimeoutMs = Math.max(
  1000,
  Number(process.env.DB_HEALTHCHECK_TIMEOUT_MS) || 10000,
);
app.get(["/api/db-status", "/api/ready"], async (req, res) => {
  let timeout;
  const checks = { database: "error", redis: "not_required" };
  try {
    const prismaInstance = require("./config/database");
    await Promise.race([
      prismaInstance.$queryRaw`SELECT 1`,
      new Promise((_, reject) => {
        timeout = setTimeout(() => {
          const error = new Error(
            `Database readiness check timed out after ${databaseHealthcheckTimeoutMs}ms`,
          );
          error.code = "DB_HEALTHCHECK_TIMEOUT";
          reject(error);
        }, databaseHealthcheckTimeoutMs);
      }),
    ]);
    checks.database = "connected";

    // Redis-backed rate limits, locks, and realtime fan-out must be shared by
    // all replicas. Local development and tests intentionally remain usable
    // without Redis; production readiness does not.
    if (process.env.NODE_ENV === "production") {
      const redis = await pingRedis();
      checks.redis = redis.connected ? "connected" : "not_configured";
      if (!redis.connected) {
        return res.status(503).json({
          success: false,
          database: checks.database,
          redis: checks.redis,
          storage: storageConfigured ? storageProvider : "not_configured",
          reason: "Redis is required for production readiness.",
        });
      }
    }
    res.json({
      success: true,
      database: checks.database,
      redis: checks.redis,
      storage: storageConfigured ? storageProvider : "not_configured",
    });
  } catch (err) {
    console.error("[readiness] database check failed:", err.message);
    res.status(503).json({ success: false, ...checks, storage: storageConfigured ? storageProvider : "not_configured" });
  } finally {
    clearTimeout(timeout);
  }
});
app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: `Cannot ${req.method} ${req.originalUrl}`,
  });
});
app.use(errorHandler);

module.exports = app;
