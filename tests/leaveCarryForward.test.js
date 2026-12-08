const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma, stubSideEffects } = require("./helpers/mockPrisma");

stubSideEffects();

const calls = { findMany: 0, updates: [], creates: [] };
mockPrisma({
  leaveType: { findMany: async () => [{ id: "t-1", daysAllowed: 12 }] },
  employee: { findMany: async () => [{ id: "e-1" }, { id: "e-2" }] },
  leaveBalance: {
    findMany: async ({ where }) => {
      calls.findMany += 1;
      return where.year === 2025
        ? [{ employeeId: "e-1", leaveTypeId: "t-1", allocatedDays: 12, usedDays: 2 }]
        : [{ id: "b-1", employeeId: "e-1", leaveTypeId: "t-1" }];
    },
    updateMany: async (args) => { calls.updates.push(args); },
    createMany: async (args) => { calls.creates.push(args); },
  },
  $transaction: async (writes) => Promise.all(writes),
});

const leaveService = require("../src/services/leave.service");

describe("year-end carry forward", () => {
  it("caps carried days and creates missing balances in bulk", async () => {
    const result = await leaveService.carryForward("org-1", { fromYear: 2025, toYear: 2026, maxDays: 5 });
    assert.equal(result.balancesUpdated, 2);
    assert.equal(calls.findMany, 2);
    assert.equal(calls.updates[0].data.allocatedDays, 17);
    assert.deepEqual(calls.creates[0].data.map((row) => [row.employeeId, row.allocatedDays]), [["e-2", 12]]);
  });
});
