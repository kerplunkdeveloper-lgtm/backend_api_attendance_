const test = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma, stubSideEffects } = require("./helpers/mockPrisma");

stubSideEffects();
const rows = Array.from({ length: 45 }, (_, i) => ({ id: `a${String(i + 1).padStart(2, "0")}`, status: i % 2 ? "ASSIGNED" : "AVAILABLE", purchaseCost: 100, assignedTo: null, organizationId: "org-1" }));
let lastFind;
mockPrisma({
  asset: {
    count: async () => rows.length,
    findMany: async (args) => {
      if (args.select) return rows; // org-wide metrics query
      lastFind = args;
      const start = args.skip || 0;
      return rows.slice(start, args.take ? start + args.take : undefined);
    },
  },
});
const assetService = require("../src/services/asset.service");

test("returns one page with totals and keeps org-wide metrics", async () => {
  const result = await assetService.getAssets("org-1", { page: "2", limit: "20" });
  assert.equal(result.assets.length, 20);
  assert.equal(result.assets[0].id, "a21");
  assert.deepEqual(result.pagination, { page: 2, limit: 20, total: 45, totalPages: 3 });
  assert.equal(result.metrics.totalAssets, 45);
  assert.deepEqual(lastFind.orderBy, [{ updatedAt: "desc" }, { id: "asc" }]);
});

test("the last page is short and an out-of-range page falls back to the last page", async () => {
  const last = await assetService.getAssets("org-1", { page: 3, limit: 20 });
  assert.equal(last.assets.length, 5);
  const beyond = await assetService.getAssets("org-1", { page: 99, limit: 20 });
  assert.equal(beyond.pagination.page, 3);
  assert.equal(beyond.assets.length, 5);
});

test("limit is capped at 100 and callers without a page still receive every asset", async () => {
  const capped = await assetService.getAssets("org-1", { page: 1, limit: 5000 });
  assert.equal(capped.pagination.limit, 100);
  assert.equal(capped.assets.length, 45);
  const all = await assetService.getAssets("org-1", {});
  assert.equal(all.assets.length, 45);
  assert.equal(all.pagination.totalPages, 1);
});

test("branch and department filters match the asset itself or its assignee", async () => {
  await assetService.getAssets("org-1", { page: 1, limit: 20, branchId: "br-1", departmentId: "dp-1" });
  assert.deepEqual(lastFind.where.AND, [
    { OR: [{ branchId: "br-1" }, { assignedTo: { branchId: "br-1" } }] },
    { OR: [{ departmentId: "dp-1" }, { assignedTo: { departmentId: "dp-1" } }] },
  ]);
  assert.equal(lastFind.where.OR, undefined, "location filters must not clobber the search OR");

  await assetService.getAssets("org-1", { page: 1, search: "mac", branchId: "ALL", departmentId: "" });
  assert.equal(lastFind.where.AND, undefined);
  assert.ok(Array.isArray(lastFind.where.OR));
});
