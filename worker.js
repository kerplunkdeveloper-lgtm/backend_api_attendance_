require("dotenv").config();

const prisma = require("./src/config/database");
const { disconnectRedis } = require("./src/config/redis");
const asyncJobService = require("./src/services/async-job.service");

let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[jobs] ${signal} received; stopping worker`);
  try {
    await asyncJobService.stopWorker();
    await prisma.$disconnect();
    await disconnectRedis();
    process.exit(0);
  } catch (error) {
    console.error("[jobs] shutdown failed:", error.message);
    process.exit(1);
  }
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

asyncJobService.startWorker().catch((error) => {
  console.error("[jobs] worker stopped unexpectedly:", error.message);
  process.exitCode = 1;
});
