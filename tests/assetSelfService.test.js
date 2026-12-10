const test = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma, stubSideEffects } = require("./helpers/mockPrisma");

stubSideEffects();
let createdAsset;
let createdApproval;
const prisma = mockPrisma({
  assetSettings: { findUnique: async () => ({ config: { approvalWorkflow: "MANAGER_ADMIN" } }) },
  assetCategory: { findFirst: async () => ({ id: "cat-1", name: "IT & Electronics" }), create: async ({ data }) => data },
  employee: { findFirst: async () => null },
  asset: {
    create: async ({ data }) => (createdAsset = { id: "asset-1", ...data }),
    findFirst: async () => createdAsset,
    update: async ({ data }) => (createdAsset = { ...createdAsset, ...data }),
    findMany: async () => [createdAsset],
  },
  assetApproval: {
    create: async ({ data }) => (createdApproval = { id: "approval-1", decision: "PENDING", ...data }),
    findFirst: async () => ({ ...createdApproval, asset: createdAsset }),
    update: async ({ data }) => Object.assign(createdApproval, data),
    findMany: async () => [createdApproval],
  },
  assetAssignment: { create: async ({ data }) => data },
  $transaction: async (callback) => callback(prisma),
});
const service = require("../src/services/assetSelfService");

test("self-registration uses the authenticated employee and starts manager approval", async () => {
  createdAsset = null;
  const employee = { id: "emp-1", firstName: "Asha", reportingManagerId: "manager-1", departmentId: "dept-1", branchId: "branch-1" };
  const asset = await service.submit("org-1", employee, { name: "Camera", categoryId: "cat-1", ownershipType: "COMPANY_OWNED" });
  assert.equal(asset.submittedById, "emp-1");
  assert.equal(asset.assignedToId, null);
  assert.equal(asset.approvalStatus, "PENDING");
  assert.equal(createdApproval.approverId, "manager-1");
  assert.equal(createdApproval.stage, "MANAGER");
});

test("submitter cannot approve their own registration", async () => {
  createdAsset = { id: "asset-1", submittedById: "emp-1", ownershipType: "EMPLOYEE_OWNED" };
  createdApproval = { id: "approval-1", assetId: "asset-1", organizationId: "org-1", approverId: "emp-1", stage: "MANAGER", decision: "PENDING", asset: createdAsset };
  await assert.rejects(service.decide("org-1", "approval-1", { role: "MANAGER", employee: { id: "emp-1" } }, "APPROVE"), /cannot approve your own/i);
});

test("personal registration policy blocks employee-owned submissions", async () => {
  prisma.assetSettings.findUnique = async () => ({ config: { approvalWorkflow: "MANAGER", personalRegistration: false } });
  await assert.rejects(service.submit("org-1", { id: "emp-1" }, { name: "Phone", categoryId: "cat-1", ownershipType: "EMPLOYEE_OWNED" }), /personal asset registration is disabled/i);
  prisma.assetSettings.findUnique = async () => ({ config: { approvalWorkflow: "MANAGER_ADMIN" } });
});
