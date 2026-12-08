const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma } = require("./helpers/mockPrisma");

let log;
let created;
let deleted;
const tx = {
  auditLog: {
    create: async ({ data }) => { created.push(data); },
    deleteMany: async ({ where }) => { deleted.push(where); },
  },
};
mockPrisma({ auditLog: { findFirst: async () => log }, $transaction: async (run) => run(tx) });

const service = require("../src/services/correction-log.service");
const admin = { id: "u-admin", role: "COMPANY_ADMIN" };

describe("deleting correction log entries", () => {
  beforeEach(() => {
    log = { id: "l-1", eventType: "ADMIN_CORRECTION", details: "marked PRESENT", createdAt: new Date("2026-12-01T00:00:00Z") };
    created = [];
    deleted = [];
  });

  it("is refused for HR", async () => {
    await assert.rejects(service.remove("org-1", "l-1", { id: "u-hr", role: "HR" }), { statusCode: 403 });
    assert.equal(deleted.length, 0);
  });

  it("records who deleted the entry and what it said", async () => {
    await service.remove("org-1", "l-1", admin);
    assert.equal(created[0].userId, "u-admin");
    assert.match(created[0].details, /marked PRESENT/);
    assert.deepEqual(deleted, [{ id: "l-1", organizationId: "org-1" }]);
  });

  it("never deletes a deletion record", async () => {
    log.eventType = "CORRECTION_LOG_DELETED";
    await assert.rejects(service.remove("org-1", "l-1", admin), { statusCode: 403 });
    assert.equal(deleted.length, 0);
  });
});
