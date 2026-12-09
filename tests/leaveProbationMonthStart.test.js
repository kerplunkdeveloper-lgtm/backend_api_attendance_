const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma, stubSideEffects } = require("./helpers/mockPrisma");

stubSideEffects();
mockPrisma({ leaveRequest: { findMany: async () => [] } });

const leaveService = require("../src/services/leave.service");
const policy = { probationMonths: 3, permissionRequiresProbation: true, monthlyPaidLeaveDays: 1, paidLeaveCarryForward: true };
const eligibleFrom = async (joined, extra) => {
  const result = await leaveService.getEligibilityForEmployee({ dateOfJoining: new Date(`${joined}T00:00:00Z`) }, "org-1", { ...policy, ...extra });
  return result.eligibleFrom.toISOString().slice(0, 10);
};

describe("paid leave opens on the day probation ends", () => {
  it("opens on the probation end date, not the next month", async () => {
    assert.equal(await eligibleFrom("2026-01-15"), "2026-04-15");
    assert.equal(await eligibleFrom("2026-09-07"), "2026-12-07");
  });

  it("keeps a completion that falls on the 1st", async () => {
    assert.equal(await eligibleFrom("2026-01-01"), "2026-04-01");
  });

  it("handles short months and year ends", async () => {
    assert.equal(await eligibleFrom("2025-11-30"), "2026-02-28");
    assert.equal(await eligibleFrom("2026-11-10"), "2027-02-10");
  });

  it("accrues the completion month straight away", async () => {
    const status = await leaveService.getMonthlyPaidLeaveStatus({
      employee: { id: "e-1", createdAt: new Date("2026-09-07T00:00:00Z") },
      organizationId: "org-1",
      policy,
      eligibleFrom: new Date("2026-12-07T00:00:00Z"),
      leaveDate: new Date("2026-12-09T00:00:00Z"),
    });
    assert.equal(status.accruedDays, 1);
  });

  it("does not delay anyone when there is no probation", async () => {
    assert.equal(await eligibleFrom("2026-01-15", { probationMonths: 0 }), "2026-01-15");
  });

  it("accrues from the eligibility month and carries forward", async () => {
    const status = await leaveService.getMonthlyPaidLeaveStatus({
      employee: { id: "e-1", createdAt: new Date("2026-01-15T00:00:00Z") },
      organizationId: "org-1",
      policy,
      eligibleFrom: new Date("2026-05-01T00:00:00Z"),
      leaveDate: new Date("2026-07-10T00:00:00Z"),
    });
    assert.equal(status.accruedDays, 3);
  });
});
