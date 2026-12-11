const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma, installModule } = require("./helpers/mockPrisma");

let rows;
let claims;
let settlements;
const matchesName = (row, where) => !where.name || row.name.toLowerCase() === String(where.name.equals).toLowerCase();
const db = mockPrisma({
  travelLocation: {
    findMany: async ({ where }) => rows.filter((row) => row.organizationId === where.organizationId && (where.isActive === undefined || row.isActive === where.isActive) && (!where.id?.in || where.id.in.includes(row.id))).sort((a, b) => a.name.localeCompare(b.name)),
    findFirst: async ({ where }) => rows.find((row) => row.organizationId === where.organizationId && (!where.id || (where.id.not ? row.id !== where.id.not : row.id === where.id)) && (where.isActive === undefined || row.isActive === where.isActive) && matchesName(row, where)) || null,
    create: async ({ data }) => { const row = { id: `tl-${rows.length + 1}`, isActive: true, ...data }; rows.push(row); return row; },
    updateMany: async ({ where, data }) => { const hit = rows.filter((row) => row.id === where.id && row.organizationId === where.organizationId); hit.forEach((row) => Object.assign(row, data)); return { count: hit.length }; },
    deleteMany: async ({ where }) => { const before = rows.length; rows = rows.filter((row) => !(row.id === where.id && row.organizationId === where.organizationId)); return { count: before - rows.length }; },
  },
  travelAllowanceRequest: { count: async () => claims },
  shootSettlement: { count: async () => settlements },
  branch: { create: async () => { throw new Error("a travel location must never create a branch"); } },
  $transaction: async (ops) => Promise.all(ops),
});
installModule(require.resolve("../src/services/policy.service"), { getPolicy: async () => ({ travelAllowanceEnabled: true, travelAllowanceMultiplier: 1 }) });
const service = require("../src/services/travel-allowance.service");

describe("travel locations (separate from branches)", () => {
  beforeEach(() => {
    rows = [{ id: "tl-0", organizationId: "org-1", name: "Salem", address: null, travelHours: 5, isActive: true }];
    claims = 0;
    settlements = 0;
  });

  it("creates a travel location without touching branches", async () => {
    const result = await service.createLocation("org-1", { name: "  Chennai ", address: "OMR", travelHours: "4" });
    assert.deepEqual(result.locations.map((item) => item.name), ["Chennai", "Salem"]);
    assert.equal(Number(result.locations[0].travelHours), 4);
    assert.equal(rows.find((row) => row.name === "Chennai").organizationId, "org-1");
  });

  it("validates name, hours and duplicates", async () => {
    await assert.rejects(service.createLocation("org-1", { name: "  " }), { statusCode: 400 });
    await assert.rejects(service.createLocation("org-1", { name: "Pune", travelHours: 25 }), /between 0 and 24/);
    await assert.rejects(service.createLocation("org-1", { name: "salem" }), { statusCode: 409 });
    await assert.rejects(service.createLocation("org-1", { name: "Pune", travelHours: "abc" }), /between 0 and 24/);
  });

  it("renames, edits hours and saves hours in bulk (accepting the old branchId key)", async () => {
    await service.updateLocation("org-1", "tl-0", { name: "Salem city", address: "Fort", travelHours: 6 });
    assert.deepEqual({ ...rows[0] }, { id: "tl-0", organizationId: "org-1", name: "Salem city", address: "Fort", travelHours: 6, isActive: true });
    await service.saveLocations("org-1", { locations: [{ branchId: "tl-0", travelHours: 7.5 }] });
    assert.equal(rows[0].travelHours, 7.5);
    await assert.rejects(service.saveLocations("org-1", { locations: [{ locationId: "foreign", travelHours: 1 }] }), { statusCode: 404 });
    await assert.rejects(service.saveLocations("org-1", { locations: [{ locationId: "tl-0", travelHours: 1 }, { locationId: "tl-0", travelHours: 2 }] }), /once/);
    await assert.rejects(service.updateLocation("org-2", "tl-0", { name: "X" }), { statusCode: 404 });
  });

  it("deletes an unused location but only hides one with claim history", async () => {
    const afterDelete = await service.removeLocation("org-1", "tl-0");
    assert.equal(afterDelete.locations.length, 0);
    assert.equal(rows.length, 0);

    rows = [{ id: "tl-9", organizationId: "org-1", name: "Goa", travelHours: 8, isActive: true }];
    claims = 2;
    const afterHide = await service.removeLocation("org-1", "tl-9");
    assert.equal(afterHide.locations.length, 0);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].isActive, false);
    await assert.rejects(service.removeLocation("org-1", "missing"), { statusCode: 404 });
  });
});
