const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma, stubSideEffects } = require("./helpers/mockPrisma");

stubSideEffects();

const writes = [];
mockPrisma({
  shootSettlement: {
    findFirst: async () => ({ id: "s-1", employeeId: "e-1", status: "PENDING", shootOvertimeStatus: "PENDING", employee: { userId: "u-owner" } }),
    update: async (args) => { writes.push(args); return {}; },
  },
});

const service = require("../src/services/shoot-settlement.service");

describe("shoot settlement self review", () => {
  it("blocks reviewing your own settlement", async () => {
    await assert.rejects(service.review("s-1", "org-1", "u-owner", "HR", { status: "APPROVED" }), { statusCode: 403 });
    assert.equal(writes.length, 0);
  });

  it("blocks reviewing your own shoot overtime", async () => {
    await assert.rejects(service.reviewOvertime("s-1", "org-1", "u-owner", "HR", { kind: "SHOOT", status: "APPROVED" }), { statusCode: 403 });
    assert.equal(writes.length, 0);
  });
});
