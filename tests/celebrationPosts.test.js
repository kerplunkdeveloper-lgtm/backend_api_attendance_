const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma, installModule } = require("./helpers/mockPrisma");

const NOW = new Date("2026-12-14T06:00:00.000Z");
const day = (value) => new Date(`${value}T00:00:00.000Z`);

let rows;
let sent;
let employees;

mockPrisma({
  announcement: {
    deleteMany: async () => ({ count: 0 }),
    findFirst: async ({ where }) =>
      rows.find((r) => r.organizationId === where.organizationId
        && (where.id ? r.id === where.id : r.title === where.title && r.expiresAt > where.expiresAt.gt)) || null,
    findMany: async () => rows,
    create: async ({ data }) => {
      const row = { id: `a${rows.length + 1}`, ...data };
      rows.push(row);
      return row;
    },
    update: async ({ where, data }) => Object.assign(rows.find((r) => r.id === where.id), data),
    delete: async ({ where }) => {
      rows = rows.filter((r) => r.id !== where.id);
    },
  },
  organization: { findMany: async () => [{ id: "org-1", name: "Acme", timezone: "Asia/Kolkata" }] },
  employee: { findMany: async () => employees },
  user: { findMany: async () => [{ id: "u1" }, { id: "u2" }] },
});
installModule(require.resolve("../src/services/notification-delivery.service"), {
  createMany: async ({ data }) => {
    sent.push(data);
    return { count: data.length };
  },
});

const notifications = require("../src/services/notification.service");
const announcements = require("../src/services/announcement.service");

const person = (firstName, born, joined = null) => ({
  id: firstName, firstName, lastName: null, dateOfBirth: born && day(born), dateOfJoining: joined && day(joined),
});

beforeEach(() => {
  rows = [];
  sent = [];
  employees = [person("Asha", "1994-12-14"), person("Ben", "1990-12-14"), person("Chris", null, "2023-12-14")];
});

describe("daily celebration notices", () => {
  it("keeps one notice per person but sends one notification per occasion", async () => {
    await notifications.sendDailyCelebrationAnnouncements(NOW, "org-1");
    assert.deepEqual(rows.map((r) => r.title), ["Birthday today: Asha", "Birthday today: Ben", "Work anniversary today: Chris"]);
    assert.deepEqual(sent.map((batch) => batch[0].title), ["2 birthdays today", "Work anniversary today: Chris"]);
    assert.equal(sent[0][0].message, "Wish Asha and Ben a happy birthday!");
    assert.equal(sent[0].length, 2);
  });

  it("does not repeat itself on the next refresh or on parallel refreshes", async () => {
    await Promise.all([
      notifications.sendDailyCelebrationAnnouncements(NOW, "org-1"),
      notifications.sendDailyCelebrationAnnouncements(NOW, "org-1"),
    ]);
    await notifications.sendDailyCelebrationAnnouncements(NOW, "org-1");
    assert.equal(rows.length, 3);
    assert.equal(sent.length, 2);
  });

  it("stays deleted after an admin removes it", async () => {
    await notifications.sendDailyCelebrationAnnouncements(NOW, "org-1");
    rows.forEach((row) => { row.expiresAt = new Date(Date.now() + 86400000); });
    const admin = { id: "u-admin", role: "COMPANY_ADMIN" };
    await announcements.remove("org-1", admin, "a1");
    await notifications.sendDailyCelebrationAnnouncements(NOW, "org-1");
    assert.equal(rows.length, 3, "not generated again");
    assert.equal(sent.length, 2, "nobody is notified again");
    const visible = await announcements.list("org-1", admin);
    assert.deepEqual(visible.map((r) => r.id), ["a2", "a3"]);
  });
});
