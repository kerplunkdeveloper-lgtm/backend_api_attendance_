const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma, stubSideEffects } = require("./helpers/mockPrisma");

stubSideEffects();

let currentExit;
const persistExitUpdate = async ({ data }) => {
  currentExit = { ...currentExit, ...data };
  return currentExit;
};
const prismaMock = mockPrisma({
  employeeExit: {
    findFirst: async () => currentExit,
    update: persistExitUpdate,
  },
  employee: { update: async () => ({}) },
  auditLog: { create: async () => ({}) },
  $transaction: async (callback) => callback({
    employeeExit: { update: persistExitUpdate },
    employee: { update: async () => ({}) },
  }),
});
const offboardingService = require("../src/services/offboarding.service");

const makeExit = (overrides = {}) => ({
  id: "exit-1",
  organizationId: "org-1",
  employeeId: "emp-1",
  status: "RESIGNED",
  resignationDate: new Date("2026-12-01T00:00:00.000Z"),
  preferredLastWorkingDate: new Date("2026-12-31T00:00:00.000Z"),
  approvedLastWorkingDate: null,
  noticePeriodDays: 30,
  isNoticeWaived: false,
  reason: "New opportunity",
  employeeComments: null,
  finalSettlement: null,
  clearances: [],
  employee: {
    id: "emp-1",
    firstName: "Ravi",
    lastName: "Kumar",
    employeeCode: "WP-01",
    user: { id: "user-1", role: "EMPLOYEE" },
  },
  ...overrides,
});

describe("editing an offboarding case", () => {
  beforeEach(() => {
    currentExit = makeExit();
  });

  it("updates a pending case and keeps the review status unchanged", async () => {
    const result = await offboardingService.editExitDetails(
      "org-1",
      "exit-1",
      { reason: "Personal reasons", resignationDate: "2026-12-02", preferredLastWorkingDate: "2027-01-01", noticePeriodDays: 30 },
      { id: "hr-1", role: "HR" },
    );

    assert.equal(result.status, "RESIGNED");
    assert.equal(result.reason, "Personal reasons");
    assert.equal(result.resignationDate.toISOString().slice(0, 10), "2026-12-02");
    assert.equal(result.preferredLastWorkingDate.toISOString().slice(0, 10), "2027-01-01");
  });

  it("updates active notice details and the employee's last working day", async () => {
    currentExit = makeExit({ status: "NOTICE_PERIOD", approvedLastWorkingDate: new Date("2026-12-31T00:00:00.000Z") });
    let employeeUpdate;
    prismaMock.$transaction = async (callback) => callback({
      employeeExit: { update: persistExitUpdate },
      employee: { update: async (args) => { employeeUpdate = args; return {}; } },
    });

    const result = await offboardingService.editExitDetails(
      "org-1",
      "exit-1",
      { approvedLastWorkingDate: "2027-01-15", isNoticeWaived: true },
      { id: "admin-1", role: "COMPANY_ADMIN" },
    );

    assert.equal(result.isNoticeWaived, true);
    assert.equal(employeeUpdate.data.lastWorkingDay.toISOString().slice(0, 10), "2027-01-15");
  });

  it("rejects invalid dates and locks timeline edits after settlement is calculated", async () => {
    await assert.rejects(
      offboardingService.editExitDetails("org-1", "exit-1", { preferredLastWorkingDate: "not-a-date" }, { id: "hr-1", role: "HR" }),
      (error) => error.statusCode === 400,
    );
    await assert.rejects(
      offboardingService.editExitDetails("org-1", "exit-1", { preferredLastWorkingDate: "2026-02-31" }, { id: "hr-1", role: "HR" }),
      (error) => error.statusCode === 400,
    );

    currentExit = makeExit({ status: "SETTLEMENT_CALCULATED" });
    await assert.rejects(
      offboardingService.editExitDetails("org-1", "exit-1", { noticePeriodDays: 45 }, { id: "hr-1", role: "HR" }),
      (error) => error.statusCode === 409,
    );
  });

  it("does not allow a manager to change employee exit details", async () => {
    await assert.rejects(
      offboardingService.editExitDetails("org-1", "exit-1", { reason: "Changed" }, { id: "manager-1", role: "MANAGER" }),
      (error) => error.statusCode === 403,
    );
  });
});
