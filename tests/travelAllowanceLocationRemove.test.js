const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma, installModule } = require("./helpers/mockPrisma");

let updateArgs;
const db = mockPrisma({
  branch: {
    updateMany: async (args) => { updateArgs = args; return { count: 1 }; },
    findMany: async () => [],
  },
});
installModule(require.resolve("../src/services/policy.service"), { getPolicy: async () => ({ travelAllowanceEnabled: true, travelAllowanceMultiplier: 1 }) });
const travelAllowanceService = require("../src/services/travel-allowance.service");

describe("removing a shoot travel destination", () => {
  it("disables the destination and clears its hours without deleting its branch", async () => {
    const result = await travelAllowanceService.removeLocation("org-1", "branch-1");

    assert.deepEqual(updateArgs.where, { id: "branch-1", organizationId: "org-1" });
    assert.deepEqual(updateArgs.data, { isTravelDestination: false, travelHours: null });
    assert.equal(typeof db.branch.delete, "undefined");
    assert.equal(result.locations.length, 0);
  });

  it("returns not found when the branch does not belong to the company", async () => {
    db.branch.updateMany = async () => ({ count: 0 });
    await assert.rejects(travelAllowanceService.removeLocation("org-1", "foreign-branch"), { statusCode: 404 });
  });
});
