const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma, stubSideEffects, installModule } = require("./helpers/mockPrisma");

stubSideEffects();
installModule(require.resolve("../src/services/audit.service"), { logAction: async () => ({}) });
const uploaded = [];
installModule(require.resolve("../src/config/cloudinary"), {
  uploadBuffer: async (buffer, options) => { uploaded.push(options.folder); return { public_id: "pid-1", secure_url: "https://img.test/pid-1.png" }; },
});
installModule(require.resolve("../src/config/s3"), { uploadBuffer: async () => ({ key: "k" }), deleteObject: async () => {}, getFileContent: async () => ({}) });
installModule(require.resolve("../src/services/storage-quota.service"), { assertStorageAvailable: async () => {}, addStorageObject: async () => {} });
installModule(require.resolve("../src/middleware/upload.middleware"), { assertSniffedType: () => {} });

const ORG = "org-1";
const employees = {
  emp: { id: "e-emp", userId: "u-emp", firstName: "Karthik", lastName: "R", departmentId: "d-dev", reportingManagerId: "e-lead", employeeCode: "E1", department: { name: "Development" }, user: { role: "EMPLOYEE" } },
  lead: { id: "e-lead", userId: "u-lead", firstName: "Lead", lastName: "One", departmentId: "d-dev", reportingManagerId: null, employeeCode: "E2", department: { name: "Development" }, user: { role: "TEAM_LEADER" } },
  admin: { id: "e-admin", userId: "u-admin", firstName: "Ad", lastName: "Min", departmentId: null, reportingManagerId: null, employeeCode: "E3", department: null, user: { role: "COMPANY_ADMIN" } },
  other: { id: "e-other", userId: "u-other", firstName: "Other", lastName: "Dept", departmentId: "d-design", reportingManagerId: null, employeeCode: "E4", department: { name: "Design" }, user: { role: "EMPLOYEE" } },
};
const requests = [];
const events = [];
const settings = {};

const matches = (row, where = {}) => Object.entries(where).every(([key, value]) => {
  if (key === "OR") return value.some((clause) => matches(row, clause));
  if (key === "requester") return Object.entries(value).every(([k, v]) => row.requester?.[k] === v);
  if (value && typeof value === "object" && "in" in value) return value.in.includes(row[key]);
  return row[key] === value;
});
const withRequester = (row) => row && { ...row, requester: Object.values(employees).find((e) => e.id === row.requesterId) };

mockPrisma({
  employee: {
    findFirst: async ({ where }) => Object.values(employees).find((e) => (where.userId ? e.userId === where.userId : e.id === where.id)) || null,
    findUnique: async ({ where }) => Object.values(employees).find((e) => e.id === where.id) || null,
  },
  user: { findMany: async () => [] },
  companyRequest: {
    aggregate: async () => ({ _max: { requestNo: requests.reduce((max, row) => Math.max(max, row.requestNo), 0) || null } }),
    create: async ({ data }) => { const row = { id: `r-${requests.length + 1}`, createdAt: new Date(), status: "SUBMITTED", ...data }; requests.push(row); return withRequester(row); },
    findFirst: async ({ where }) => withRequester(requests.find((row) => matches(withRequester(row), where))) || null,
    findUnique: async ({ where }) => withRequester(requests.find((row) => row.id === where.id)) || null,
    findMany: async ({ where }) => requests.filter((row) => matches(withRequester(row), where)).map(withRequester),
    updateMany: async ({ where, data }) => {
      const hits = requests.filter((row) => matches(row, where));
      hits.forEach((row) => Object.assign(row, data));
      return { count: hits.length };
    },
  },
  companyRequestEvent: { create: async ({ data }) => { events.push(data); return data; } },
  companyRequestSettings: {
    findUnique: async () => (settings.monthlyBudget === undefined ? null : { monthlyBudget: settings.monthlyBudget }),
    upsert: async ({ create }) => { settings.monthlyBudget = create.monthlyBudget; },
  },
  $transaction: async (fn) => fn(require("../src/config/database")),
});

const service = require("../src/services/company-request.service");
const as = (key, role) => ({ id: employees[key].userId, role, organizationId: ORG, email: `${key}@x.test` });
const tomorrow = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
const nextMonthDay = (() => { const d = new Date(); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 15)).toISOString().slice(0, 10); })();

describe("company request workflow", () => {
  let id;

  it("rejects an incomplete request with a clear message", async () => {
    await assert.rejects(() => service.create(ORG, as("emp", "EMPLOYEE"), { category: "HARDWARE", particulars: "Mouse", quantity: 1 }), /reason/i);
    await assert.rejects(() => service.create(ORG, as("emp", "EMPLOYEE"), { category: "NOPE", particulars: "Mouse", justification: "x", quantity: 1 }), /category/i);
  });

  it("creates a numbered request awaiting approval", async () => {
    const created = await service.create(ORG, as("emp", "EMPLOYEE"), { category: "STORAGE_MEDIA", particulars: "External SSD", quantity: 2, justification: "Archive footage", requiredBy: tomorrow, indicativePrice: "9,500" });
    id = created.id;
    assert.equal(created.reference, "REQ-0001");
    assert.equal(created.status, "SUBMITTED");
    assert.equal(created.indicativePrice, 9500);
    assert.equal(created.canCancel, true);
    assert.equal(created.canDecide, false);
  });

  it("blocks self-approval and other-team leads from seeing it, lets the team lead decide", async () => {
    await assert.rejects(() => service.decide(ORG, as("emp", "EMPLOYEE"), id, { decision: "APPROVE" }), /cannot approve your own/i);
    await assert.rejects(() => service.get(ORG, as("other", "EMPLOYEE"), id), /not found/i);
    const seen = await service.get(ORG, as("lead", "TEAM_LEADER"), id);
    assert.equal(seen.canDecide, true);
    await assert.rejects(() => service.decide(ORG, as("lead", "TEAM_LEADER"), id, { decision: "REJECT" }), /reason/i);
  });

  it("approval unlocks admin planning; costs and dates are validated", async () => {
    const approved = await service.decide(ORG, as("lead", "TEAM_LEADER"), id, { decision: "APPROVE", note: "OK" });
    assert.equal(approved.status, "APPROVED");
    await assert.rejects(() => service.decide(ORG, as("lead", "TEAM_LEADER"), id, { decision: "APPROVE" }), /already been decided/i);
    await assert.rejects(() => service.plan(ORG, as("lead", "TEAM_LEADER"), id, { finalCost: 1, deliveryDate: nextMonthDay }), /admin or finance/i);
    await assert.rejects(() => service.plan(ORG, as("admin", "COMPANY_ADMIN"), id, { finalCost: "abc", deliveryDate: nextMonthDay }), /valid amount/i);
    await assert.rejects(() => service.plan(ORG, as("admin", "COMPANY_ADMIN"), id, { finalCost: 19000 }), /delivery date/i);
    const planned = await service.plan(ORG, as("admin", "COMPANY_ADMIN"), id, { finalCost: 19000, deliveryDate: nextMonthDay, vendor: "Amazon" });
    assert.equal(planned.status, "SCHEDULED");
    assert.equal(planned.finalCost, 19000);
    assert.equal(planned.canMarkOrdered, true);
  });

  it("feeds committed money into the month it is delivered, then walks to delivered", async () => {
    const summary = await service.summary(ORG, as("admin", "COMPANY_ADMIN"));
    assert.equal(summary.next6Months.committed, 19000);
    assert.equal(summary.months[1].committed, 19000);
    assert.equal(summary.byTeam[0].team, "Development");
    await assert.rejects(() => service.advance(ORG, as("admin", "COMPANY_ADMIN"), id, { to: "WRONG" }), /ordered or delivered/i);
    assert.equal((await service.advance(ORG, as("admin", "COMPANY_ADMIN"), id, { to: "ORDERED" })).status, "ORDERED");
    assert.equal((await service.advance(ORG, as("admin", "COMPANY_ADMIN"), id, { to: "DELIVERED" })).status, "DELIVERED");
    const after = await service.summary(ORG, as("admin", "COMPANY_ADMIN"));
    assert.equal(after.next6Months.total, 0); // delivered requests no longer need funds
    assert.deepEqual(events.map((event) => event.action), ["SUBMITTED", "APPROVED", "PLANNED", "ORDERED", "DELIVERED"]);
  });

  it("stores an optional reference photo and exposes it only through the API route", async () => {
    const photo = { buffer: Buffer.from("x"), mimetype: "image/png", size: 1 };
    const withPhoto = await service.create(ORG, as("emp", "EMPLOYEE"), { category: "OTHER", particulars: "Chair", quantity: 1, justification: "Old one broke" }, photo);
    assert.equal(withPhoto.referenceImageUrl, `/api/company-requests/${withPhoto.id}/reference-image`);
    assert.equal(withPhoto.referenceImageKey, undefined); // storage details never leave the server
    assert.match(uploaded[0], /company-requests$/);
    await assert.rejects(() => service.create(ORG, as("emp", "EMPLOYEE"), { category: "OTHER", particulars: "Chair", quantity: 1, justification: "x" }, { buffer: Buffer.from("x"), mimetype: "application/pdf", size: 1 }), /JPG, PNG or WebP/);
    await assert.rejects(() => service.create(ORG, as("emp", "EMPLOYEE"), { category: "OTHER", particulars: "Chair", quantity: 1, justification: "x" }, { buffer: Buffer.from("x"), mimetype: "image/png", size: 6 * 1024 * 1024 }), /under 5 MB/);
    const noPhoto = await service.create(ORG, as("emp", "EMPLOYEE"), { category: "OTHER", particulars: "Pen", quantity: 1, justification: "x" });
    assert.equal(noPhoto.referenceImageUrl, null);
  });

  it("requester can cancel only before approval; budget is admin only", async () => {
    const second = await service.create(ORG, as("emp", "EMPLOYEE"), { category: "ACCESSORY", particulars: "Mouse", quantity: 1, justification: "Broken" });
    assert.match(second.reference, /^REQ-\d{4}$/);
    assert.equal((await service.cancel(ORG, as("emp", "EMPLOYEE"), second.id)).status, "CANCELLED");
    await assert.rejects(() => service.cancel(ORG, as("emp", "EMPLOYEE"), second.id), /only the requester|Only the requester/);
    await assert.rejects(() => service.setBudget(ORG, as("emp", "EMPLOYEE"), 100000), /Only admin/);
    assert.deepEqual(await service.setBudget(ORG, as("admin", "COMPANY_ADMIN"), "1,00,000"), { monthlyBudget: 100000 });
  });
});
