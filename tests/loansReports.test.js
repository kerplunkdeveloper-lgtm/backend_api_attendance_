const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma, installModule } = require("./helpers/mockPrisma");

// listPaged needs the where clause the service built, so the mock records it.
let lastWhere = null;
let lastPageArgs = null;
let rows = [];
let repaymentGroups = [];

const alice = { id: "emp-alice", firstName: "Alice", lastName: "Rao", employeeCode: "E1", department: { id: "d1", name: "Ops" } };
const bob = { id: "emp-bob", firstName: "Bob", lastName: "Das", employeeCode: "E2", department: null };

mockPrisma({
  organization: { findUnique: async () => ({ timezone: "Asia/Kolkata" }) },
  employee: { findFirst: async () => ({ id: "emp-alice" }) },
  loanAdvance: {
    count: async ({ where }) => {
      lastWhere = where;
      return rows.length;
    },
    findMany: async (args) => {
      if (args.take !== undefined) {
        lastPageArgs = args;
        return rows.slice(args.skip, args.skip + args.take);
      }
      lastWhere = args.where;
      return rows;
    },
  },
  loanRepayment: { groupBy: async () => repaymentGroups },
});
installModule(require.resolve("../src/services/notification.service"), {});
installModule(require.resolve("../src/services/notification-delivery.service"), {});

const loanService = require("../src/services/loan.service");
const admin = { id: "u1", role: "COMPANY_ADMIN" };

const row = (employee, status, amount, outstanding, createdAt, monthlyRecovery = 1000, type = "ADVANCE") => ({
  employeeId: employee.id,
  employee,
  status,
  type,
  amount,
  outstanding,
  monthlyRecovery,
  createdAt: new Date(createdAt),
});

beforeEach(() => {
  lastWhere = null;
  lastPageArgs = null;
  repaymentGroups = [];
  rows = [
    row(alice, "APPROVED", 6000, 4000, "2026-03-10T05:00:00Z"),
    row(alice, "CLOSED", 3000, 0, "2025-11-02T05:00:00Z"),
    row(alice, "PENDING", 2000, 2000, "2026-03-20T05:00:00Z"),
    row(bob, "APPROVED", 10000, 10000, "2026-01-05T05:00:00Z", 2500, "LOAN"),
    row(bob, "REJECTED", 9000, 9000, "2026-02-05T05:00:00Z"),
  ];
});

describe("loan list paging, filters and summary", () => {
  it("pages the list but summarises everything the filters match", async () => {
    const result = await loanService.listPaged("org-a", admin, { page: "2", limit: "2" });
    assert.equal(result.total, 5);
    assert.equal(result.totalPages, 3);
    assert.equal(result.page, 2);
    assert.equal(lastPageArgs.skip, 2);
    assert.equal(lastPageArgs.take, 2);
    assert.equal(result.records.length, 2);
    // Pending and rejected requests never paid out, so they are not "taken".
    assert.deepEqual(
      { requests: result.summary.requests, pending: result.summary.pending, taken: result.summary.taken, outstanding: result.summary.outstanding, repaid: result.summary.repaid, nextRecovery: result.summary.nextRecovery },
      { requests: 5, pending: 1, taken: 19000, outstanding: 14000, repaid: 5000, nextRecovery: 3500 },
    );
  });

  it("caps the page size", async () => {
    await loanService.listPaged("org-a", admin, { limit: "5000" });
    assert.equal(lastPageArgs.take, 100);
  });

  it("turns month and year into the organization's local-time range", async () => {
    await loanService.listPaged("org-a", admin, { month: "3", year: "2026" });
    const createdAt = lastWhere.AND.find((c) => c.createdAt).createdAt;
    // IST is UTC+5:30, so March 2026 starts at 18:30 UTC on 28 Feb and ends at 18:30 UTC on 31 Mar.
    assert.equal(createdAt.gte.toISOString(), "2026-02-28T18:30:00.000Z");
    assert.equal(createdAt.lt.toISOString(), "2026-03-31T18:30:00.000Z");
  });

  it("matches each typed word against first name, last name or code", async () => {
    await loanService.listPaged("org-a", admin, { search: "durai selvi" });
    const clauses = lastWhere.AND.filter((c) => c.employee);
    assert.equal(clauses.length, 2);
    assert.equal(clauses[0].employee.OR.length, 3);
  });

  it("rejects an unknown status or month instead of ignoring it", async () => {
    await assert.rejects(() => loanService.listPaged("org-a", admin, { status: "NOPE" }), { statusCode: 400 });
    await assert.rejects(() => loanService.listPaged("org-a", admin, { month: "13", year: "2026" }), { statusCode: 400 });
  });

  it("limits an employee to their own loans", async () => {
    await loanService.listPaged("org-a", { id: "u9", role: "EMPLOYEE" }, {});
    assert.equal(lastWhere.AND[0].employeeId, "emp-alice");
  });
});

describe("loan yearly and monthly overview", () => {
  it("totals each year and breaks the chosen year into months", async () => {
    repaymentGroups = [
      { year: 2026, month: 2, _sum: { amount: 1000 } },
      { year: 2026, month: 3, _sum: { amount: 1500 } },
      { year: 2025, month: 12, _sum: { amount: 3000 } },
    ];
    const result = await loanService.overview("org-a", admin, { year: "2026" });

    assert.equal(result.selectedYear, 2026);
    const y2026 = result.years.find((y) => y.year === 2026);
    const y2025 = result.years.find((y) => y.year === 2025);
    assert.equal(y2026.requests, 4);
    assert.equal(y2026.taken, 16000);
    assert.equal(y2026.recovered, 2500);
    assert.equal(y2025.taken, 3000);
    assert.equal(y2025.recovered, 3000);
    assert.ok(result.years[0].year >= result.years[result.years.length - 1].year, "newest year first");

    assert.equal(result.months.length, 12);
    const march = result.months.find((m) => m.month === 3);
    assert.equal(march.requests, 2);
    assert.equal(march.taken, 6000);
    assert.equal(march.pending, 1);
    assert.equal(march.recovered, 1500);
    assert.equal(result.months.find((m) => m.month === 1).taken, 10000);
    assert.equal(result.totals.recovered, 5500);
  });

  it("puts a request raised late on 31 Dec UTC into the next local year", async () => {
    rows = [row(alice, "APPROVED", 1000, 1000, "2025-12-31T19:00:00Z")]; // 00:30 on 1 Jan in IST
    const result = await loanService.overview("org-a", admin, { year: "2026" });
    assert.equal(result.years.find((y) => y.year === 2026).requests, 1);
    assert.equal(result.years.find((y) => y.year === 2025)?.requests ?? 0, 0);
  });
});

describe("loans by employee", () => {
  it("groups by employee, largest balance first, with the years each took loans", async () => {
    const result = await loanService.employeeReport("org-a", admin, {});
    assert.equal(result.total, 2);
    const [first, second] = result.records;
    assert.equal(first.employee.name, "Bob Das");
    assert.equal(first.outstanding, 10000);
    assert.deepEqual(first.years, [2026]);
    assert.equal(second.employee.name, "Alice Rao");
    assert.equal(second.requests, 3);
    assert.equal(second.taken, 9000);
    assert.equal(second.repaid, 5000);
    assert.deepEqual(second.years, [2026, 2025]);
    assert.equal(result.summary.taken, 19000);
  });

  it("pages the employee table", async () => {
    const result = await loanService.employeeReport("org-a", admin, { page: "2", limit: "1" });
    assert.equal(result.totalPages, 2);
    assert.equal(result.records.length, 1);
    assert.equal(result.records[0].employee.name, "Alice Rao");
  });

  it("gives one employee's history year by year", async () => {
    rows = rows.filter((r) => r.employeeId === alice.id);
    repaymentGroups = [{ year: 2026, month: 3, _sum: { amount: 2000 } }];
    const result = await loanService.employeeHistory("org-a", admin, alice.id);
    assert.equal(result.employee.name, "Alice Rao");
    assert.deepEqual(result.years.map((y) => y.year), [2026, 2025]);
    assert.equal(result.years[0].recovered, 2000);
    assert.equal(result.totals.taken, 9000);
  });

  it("answers 404 for an employee with no loans", async () => {
    rows = [];
    await assert.rejects(() => loanService.employeeHistory("org-a", admin, "emp-none"), { statusCode: 404 });
  });
});
