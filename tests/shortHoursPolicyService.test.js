const test = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma } = require("./helpers/mockPrisma");

const rows = [];
let seq = 0;
mockPrisma({
  shortHoursPolicy: {
    findMany: async ({ where }) => rows.filter((r) => r.organizationId === where.organizationId && (where.isActive === undefined || r.isActive === where.isActive) && (!where.NOT || r.id !== where.NOT.id)),
    findFirst: async ({ where }) => rows.find((r) => r.id === where.id && r.organizationId === where.organizationId) || null,
    create: async ({ data }) => { const row = { id: `p${++seq}`, createdAt: new Date(), updatedAt: new Date(), ...data }; rows.push(row); return row; },
    update: async ({ where, data }) => { const row = rows.find((r) => r.id === where.id); Object.assign(row, data); return row; },
    deleteMany: async ({ where }) => { const i = rows.findIndex((r) => r.id === where.id && r.organizationId === where.organizationId); if (i >= 0) rows.splice(i, 1); return { count: i >= 0 ? 1 : 0 }; },
  },
});
const policyService = require("../src/services/policy.service");

const base = { name: "Half-day rule", effectiveFrom: "2027-02-01", effectiveTo: "2027-02-28", tiers: [{ minMinutes: 240, payPercent: 50 }] };

test("creates a policy and returns date keys and sorted tiers", async () => {
  const created = await policyService.saveShortHoursPolicy("org-1", "u1", base);
  assert.equal(created.effectiveFrom, "2027-02-01");
  assert.equal(created.effectiveTo, "2027-02-28");
  assert.deepEqual(created.tiers, [{ minMinutes: 240, payPercent: 50 }]);
  assert.equal((await policyService.listShortHoursPolicies("org-1")).length, 1);
});

test("rejects an overlapping active policy but allows the next range", async () => {
  await assert.rejects(policyService.saveShortHoursPolicy("org-1", "u1", { ...base, name: "Clash", effectiveFrom: "2027-02-15", effectiveTo: null }), (e) => e.statusCode === 409 && /overlap/i.test(e.message));
  const next = await policyService.saveShortHoursPolicy("org-1", "u1", { ...base, name: "March onwards", effectiveFrom: "2027-03-01", effectiveTo: null });
  assert.equal(next.effectiveTo, null);
});

test("validates dates and names; policies are isolated per organization", async () => {
  await assert.rejects(policyService.saveShortHoursPolicy("org-2", "u1", { ...base, effectiveTo: "2027-01-01" }), /end date cannot be before/i);
  await assert.rejects(policyService.saveShortHoursPolicy("org-2", "u1", { ...base, name: " " }), /name/i);
  assert.equal((await policyService.listShortHoursPolicies("org-2")).length, 0);
  await assert.rejects(policyService.deleteShortHoursPolicy("org-2", "p1"), (e) => e.statusCode === 404);
});

test("editing keeps the same dates valid and delete removes it", async () => {
  const updated = await policyService.saveShortHoursPolicy("org-1", "u1", { name: "Renamed" }, "p1");
  assert.equal(updated.name, "Renamed");
  assert.equal(updated.effectiveFrom, "2027-02-01");
  await policyService.deleteShortHoursPolicy("org-1", "p1");
  assert.equal((await policyService.listShortHoursPolicies("org-1")).length, 1);
});
