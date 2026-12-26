// Synthetic data only: nothing here reaches a database or moves money.
const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma, stubSideEffects, installModule } = require("./helpers/mockPrisma");

let exit;
let settlementWrites;
// Set to imitate a recalculation that lands between the first read and the write.
let savedNetPayable;
const tx = {
  employeeExit: {
    updateMany: async ({ where, data }) => {
      if (where.status.notIn.includes(exit.status)) return { count: 0 };
      exit.status = data.status;
      return { count: 1 };
    },
    update: async ({ data }) => Object.assign(exit, data),
  },
  finalSettlement: {
    update: async ({ data }) => {
      settlementWrites.push(data);
      return { ...exit.finalSettlement, netPayable: savedNetPayable ?? exit.finalSettlement.netPayable, ...data };
    },
  },
  employee: { update: async () => ({}) },
  loanAdvance: { updateMany: async () => ({}) },
};
mockPrisma({
  // A copy, so two requests can both read the exit before either one writes.
  employeeExit: { findFirst: async () => structuredClone(exit) },
  // Restores the exit when the callback throws, as the real transaction rolls back.
  $transaction: async (run) => {
    const before = exit.status;
    try {
      return await run(tx);
    } catch (error) {
      if (error.rollback !== false) exit.status = before;
      throw error;
    }
  },
});
stubSideEffects();
installModule(require.resolve("../src/services/loan.service"), { outstandingForEmployee: async () => 0 });
const service = require("../src/services/offboarding.service");

const admin = { id: "u-admin", email: "admin@example.test" };
const disburse = (payload) => service.disburseSettlementAndTerminate("org-1", "exit-1", payload, admin);

describe("exit settlement disbursal", () => {
  beforeEach(() => {
    settlementWrites = [];
    savedNetPayable = undefined;
    exit = {
      id: "exit-1",
      employeeId: "emp-1",
      exitType: "RESIGNATION",
      status: "NOTICE_PERIOD",
      employee: { user: null },
      finalSettlement: { status: "DRAFT", netPayable: 12345.5, loanOrAdvanceRecovery: 0 },
    };
  });

  it("stores no payment reference when none was entered", async () => {
    await disburse({ paymentReference: "   " });
    assert.equal(settlementWrites[0].paymentReference, null);
  });

  it("stores the entered payment reference, trimmed", async () => {
    await disburse({ paymentReference: " TEST-REF-1 " });
    assert.equal(settlementWrites[0].paymentReference, "TEST-REF-1");
  });

  it("refuses when the amount on screen is not the saved amount", async () => {
    for (const expectedNetPayable of [12000, "abc", null]) {
      await assert.rejects(() => disburse({ expectedNetPayable }), { statusCode: 409 });
    }
    assert.equal(exit.status, "NOTICE_PERIOD");
  });

  it("refuses when the statement is recalculated after the request arrives", async () => {
    savedNetPayable = 999;
    await assert.rejects(() => disburse({ expectedNetPayable: 12345.5 }), { statusCode: 409 });
    assert.equal(exit.status, "NOTICE_PERIOD");
  });

  it("will not complete a withdrawn or rejected exit", async () => {
    for (const status of ["WITHDRAWN", "REJECTED"]) {
      exit.status = status;
      await assert.rejects(() => disburse({}), { statusCode: 409 });
      await assert.rejects(() => disburse({ skipSettlement: true }), { statusCode: 409 });
      assert.equal(exit.status, status);
    }
    assert.equal(settlementWrites.length, 0);
  });

  it("disburses once when two confirmations arrive together", async () => {
    const results = await Promise.allSettled([
      disburse({ expectedNetPayable: 12345.5 }),
      disburse({ expectedNetPayable: 12345.5 }),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
    assert.equal(results.find((r) => r.status === "rejected").reason.statusCode, 409);
    assert.equal(settlementWrites.length, 1);
  });

  it("does not pay without a calculated statement", async () => {
    exit.finalSettlement = null;
    await assert.rejects(() => disburse({}), { statusCode: 400 });
    assert.equal(settlementWrites.length, 0);
  });
});
