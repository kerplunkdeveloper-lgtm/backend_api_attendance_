# Async job workflow

## Runtime flow

1. An authenticated request creates an `AsyncJob` row in PostgreSQL with `QUEUED` status.
2. Redis receives the job ID as a wake-up signal when Redis is available.
3. An API process or dedicated worker claims the database row with a unique lease token.
4. The worker runs the payroll or report operation and refreshes the lease while it is active.
5. Completion or failure is saved to the database. A worker restart leaves the row available for recovery.
6. The worker scans the database every five seconds, so jobs are found even if Redis loses a message or is unavailable.
7. A stale job is retried up to five attempts by default. After that it is marked `FAILED` with a visible error.

Job claims are atomic, so multiple worker processes can share a queue. The `attempts`, `leaseToken`, and `(status, startedAt)` index are added by the migration `20261217100000_harden_async_job_recovery`.

## Local workflow

```powershell
npm run dev
```

The normal API server starts its job worker automatically. To run a dedicated worker instead:

```powershell
npm run worker
```

The worker requires the same database and Redis environment variables as the API. Redis improves pickup latency; PostgreSQL remains the durable job store.

## Production release workflow

1. Build/install dependencies and generate Prisma Client.
2. Back up the database.
3. Run `npm run db:deploy` once in the release step.
4. Start or replace the API process with `npm start` (or the existing PM2 `server.js` command).
5. If the API is deployed as a serverless function through `api/index.js`, start a persistent worker separately with `npm run worker`.
6. Check API health, then submit one payroll/report job and confirm it reaches `COMPLETED`.
7. Monitor queued/running job age and failed attempt counts. Increasing the worker count is safe; leases prevent two live workers from owning the same job at once.

`npm start` starts the API only. Migrations stay in the controlled release step and are not run concurrently by API replicas.
