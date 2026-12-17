const crypto = require("crypto");
const prisma = require("../config/database");
const { getRedis, logRedisError } = require("../config/redis");

const QUEUE = "workpulse:jobs";
const WORKER_POLL_SECONDS = 5;
const WORKER_POLL_DELAY_MS = 2000;
const JOB_HEARTBEAT_MS = Math.max(5000, Number(process.env.ASYNC_JOB_HEARTBEAT_MS) || 30000);
const JOB_LEASE_MS = Math.max(JOB_HEARTBEAT_MS * 3, Number(process.env.ASYNC_JOB_LEASE_MS) || 120000);
const MAX_JOB_ATTEMPTS = Math.max(1, Number(process.env.ASYNC_JOB_MAX_ATTEMPTS) || 5);
const RECOVERY_BATCH_SIZE = 20;

let workerRunning = false;
let workerClient = null;

const jsonSafe = (value) => JSON.parse(JSON.stringify(value));
const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function createJob({ organizationId, userId, type, payload }) {
  const job = await prisma.asyncJob.create({ data: { organizationId, userId, type, payload: payload || {} } });

  // The database row is the durable source of truth. Redis is a wake-up signal;
  // if Redis is unavailable, the worker's database scan still discovers the job.
  try {
    const redis = await getRedis();
    if (redis) await redis.lPush(QUEUE, JSON.stringify({ id: job.id }));
  } catch (error) {
    logRedisError(error);
  }
  return job;
}

async function executeJob(job, leaseToken) {
  if (job.type === "PAYROLL_GENERATE") {
    const payrollService = require("./payroll.service");
    return payrollService.generateOrganizationPayslips(
      job.organizationId,
      job.payload.month,
      job.payload.year,
      (progress) => prisma.asyncJob.updateMany({
        where: { id: job.id, status: "RUNNING", leaseToken },
        data: { progress, startedAt: new Date() },
      }).catch(() => null),
    );
  }
  if (job.type === "REPORT_DAILY") {
    const reportService = require("./report.service");
    return reportService.getDailyReport(job.organizationId, job.payload.date || undefined);
  }
  if (job.type === "REPORT_MONTHLY") {
    const reportService = require("./report.service");
    return reportService.getMonthlyReport(job.organizationId, job.payload.month, job.payload.year);
  }
  const error = new Error(`Unknown async job type: ${job.type}`);
  error.statusCode = 400;
  throw error;
}

async function failExhaustedJob(job, staleBefore) {
  const where = {
    id: job.id,
    status: "RUNNING",
    startedAt: job.startedAt ? { lte: staleBefore } : null,
    leaseToken: job.leaseToken,
    attempts: { gte: MAX_JOB_ATTEMPTS },
  };
  const changed = await prisma.asyncJob.updateMany({
    where,
    data: {
      status: "FAILED",
      progress: 100,
      error: `Worker stopped before completion after ${MAX_JOB_ATTEMPTS} attempts.`,
      completedAt: new Date(),
      leaseToken: null,
    },
  });
  return changed.count > 0;
}

async function runJob(id) {
  const job = await prisma.asyncJob.findUnique({ where: { id } });
  if (!job || job.status === "COMPLETED" || job.status === "FAILED") return job;

  const now = new Date();
  const staleBefore = new Date(now.getTime() - JOB_LEASE_MS);
  if (job.status === "RUNNING" && job.startedAt && job.startedAt > staleBefore) return job;

  if (job.status === "RUNNING" && Number(job.attempts || 0) >= MAX_JOB_ATTEMPTS) {
    await failExhaustedJob(job, staleBefore);
    return prisma.asyncJob.findUnique({ where: { id } });
  }

  const leaseToken = crypto.randomUUID();
  const claimWhere = job.status === "QUEUED"
    ? { id, status: "QUEUED" }
    : {
      id,
      status: "RUNNING",
      startedAt: job.startedAt ? { lte: staleBefore } : null,
      leaseToken: job.leaseToken,
    };
  const claimed = await prisma.asyncJob.updateMany({
    where: claimWhere,
    data: {
      status: "RUNNING",
      progress: 10,
      startedAt: now,
      completedAt: null,
      error: null,
      leaseToken,
      attempts: { increment: 1 },
    },
  });
  if (!claimed.count) return prisma.asyncJob.findUnique({ where: { id } });

  // Refresh the lease during long reports and payroll runs. A reclaimed job
  // cannot have its progress or final state overwritten by the old worker.
  const heartbeat = setInterval(() => {
    prisma.asyncJob.updateMany({
      where: { id, status: "RUNNING", leaseToken },
      data: { startedAt: new Date() },
    }).catch(() => null);
  }, JOB_HEARTBEAT_MS);
  heartbeat.unref?.();

  try {
    const result = await executeJob(job, leaseToken);
    // Payroll already persists each payslip in its own table. Avoid copying the
    // full payslip collection and its daily ledger into the job record.
    const storedResult = job.type === "PAYROLL_GENERATE"
      ? {
        month: result?.month,
        year: result?.year,
        totalGenerated: result?.totalGenerated || 0,
        totalSkipped: result?.totalSkipped || 0,
        skipped: result?.skipped || [],
      }
      : jsonSafe(result);
    await prisma.asyncJob.updateMany({
      where: { id, status: "RUNNING", leaseToken },
      data: {
        status: "COMPLETED",
        progress: 100,
        result: storedResult,
        completedAt: new Date(),
        leaseToken: null,
      },
    });
  } catch (error) {
    await prisma.asyncJob.updateMany({
      where: { id, status: "RUNNING", leaseToken },
      data: {
        status: "FAILED",
        progress: 100,
        error: String(error?.message || "Job failed").slice(0, 1000),
        completedAt: new Date(),
        leaseToken: null,
      },
    });
  } finally {
    clearInterval(heartbeat);
  }

  return prisma.asyncJob.findUnique({ where: { id } });
}

async function recoverPendingJobs() {
  const staleBefore = new Date(Date.now() - JOB_LEASE_MS);
  const candidates = await prisma.asyncJob.findMany({
    where: {
      OR: [
        { status: "QUEUED" },
        { status: "RUNNING", startedAt: null },
        { status: "RUNNING", startedAt: { lte: staleBefore } },
      ],
    },
    select: { id: true },
    orderBy: { createdAt: "asc" },
    take: RECOVERY_BATCH_SIZE,
  });
  for (const job of candidates) {
    await runJob(job.id).catch((error) => logRedisError(error));
  }
}

async function ensureWorkerClient() {
  if (workerClient?.isOpen) return true;
  try {
    const redis = await getRedis();
    if (!redis) return false;
    workerClient = redis.duplicate();
    workerClient.on("error", logRedisError);
    await workerClient.connect();
    console.log("[jobs] Redis worker connected");
    return true;
  } catch (error) {
    logRedisError(error);
    workerClient = null;
    return false;
  }
}

async function startWorker() {
  if (workerRunning) return;
  workerRunning = true;
  console.log("[jobs] durable database recovery worker started");

  while (workerRunning) {
    try {
      const hasRedis = await ensureWorkerClient();
      if (hasRedis) {
        const item = await workerClient.brPop(QUEUE, WORKER_POLL_SECONDS);
        const message = JSON.parse(item?.element || "{}");
        if (message.id) await runJob(message.id);
      } else {
        await delay(WORKER_POLL_DELAY_MS);
      }
      // Redis messages improve pickup latency, but a scan recovers messages
      // lost after BRPOP and jobs stranded by a process restart.
      await recoverPendingJobs();
    } catch (error) {
      logRedisError(error);
      await delay(WORKER_POLL_DELAY_MS);
    }
  }
}

async function stopWorker() {
  workerRunning = false;
  const client = workerClient;
  workerClient = null;
  if (client?.isOpen) await client.quit().catch(() => client.disconnect());
}

async function getJob(user, id) {
  return prisma.asyncJob.findFirst({ where: { id, organizationId: user.organizationId, userId: user.id } });
}

async function listJobs(user) {
  return prisma.asyncJob.findMany({ where: { organizationId: user.organizationId, userId: user.id }, orderBy: { createdAt: "desc" }, take: 50 });
}

module.exports = { createJob, getJob, listJobs, recoverPendingJobs, runJob, startWorker, stopWorker };
