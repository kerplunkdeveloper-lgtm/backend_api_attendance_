const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

// ---- A tiny in-memory stand-in for the Prisma calls the org chart code makes -------------------------------------
const db = { employees: [], nodes: [], members: [], history: [], exits: [], departments: [], audit: [] };
let seq = 0;
const nid = (p) => `${p}-${++seq}`;

const matches = (row, where = {}) => Object.entries(where).every(([key, cond]) => {
  if (cond === undefined) return true;
  if (key === "OR") return cond.some((c) => matches(row, c));
  if (key === "AND") return cond.every((c) => matches(row, c));
  if (key === "NOT") return !(Array.isArray(cond) ? cond.some((c) => matches(row, c)) : matches(row, cond));
  if (key === "node" || key === "employee") {
    const related = key === "node" ? db.nodes.find((n) => n.id === row.nodeId) : db.employees.find((e) => e.id === row.employeeId);
    const inner = cond && cond.is !== undefined ? cond.is : cond;
    return related ? matches(related, inner) : false;
  }
  const value = row[key];
  if (cond !== null && typeof cond === "object" && !(cond instanceof Date)) {
    if ("in" in cond) return cond.in.includes(value);
    if ("notIn" in cond) return !cond.notIn.includes(value);
    if ("not" in cond) return cond.not === null ? value != null : value !== cond.not;
    if ("startsWith" in cond) return typeof value === "string" && value.startsWith(cond.startsWith);
    return true;
  }
  return (value ?? null) === cond;
});

const withRelations = (m) => ({ ...m, node: { ...db.nodes.find((n) => n.id === m.nodeId) }, employee: db.employees.find((e) => e.id === m.employeeId) ? { ...db.employees.find((e) => e.id === m.employeeId) } : null });
const cmp = (orderBy) => (a, b) => {
  const [[k, dir]] = Object.entries(Array.isArray(orderBy) ? orderBy[0] : orderBy);
  const x = a[k] ?? 0; const y = b[k] ?? 0;
  return (x > y ? 1 : x < y ? -1 : 0) * (dir === "desc" ? -1 : 1);
};

const fake = {
  $transaction: async (fn) => fn(fake),
  employee: {
    findFirst: async ({ where }) => db.employees.find((e) => matches(e, where)) || null,
    findMany: async ({ where }) => db.employees.filter((e) => matches(e, where)),
    update: async ({ where, data }) => Object.assign(db.employees.find((e) => e.id === where.id), data),
    updateMany: async ({ where, data }) => { const rows = db.employees.filter((e) => matches(e, where)); rows.forEach((r) => Object.assign(r, data)); return { count: rows.length }; },
    count: async ({ where }) => db.employees.filter((e) => matches(e, where)).length,
  },
  department: { findMany: async () => db.departments, findFirst: async ({ where }) => db.departments.find((d) => matches(d, where)) || null },
  employeeExit: {
    findFirst: async ({ where }) => db.exits.find((e) => matches(e, where)) || null,
    findMany: async ({ where }) => db.exits.filter((e) => matches(e, where)),
  },
  user: { findMany: async () => [] },
  orgChartHistory: {
    create: async ({ data }) => { const row = { id: nid("h"), createdAt: new Date(), ...data }; db.history.push(row); return row; },
    findMany: async ({ where }) => db.history.filter((h) => matches(h, where)).sort((a, b) => b.createdAt - a.createdAt),
  },
  orgChartNode: {
    findFirst: async ({ where, select }) => { const n = db.nodes.find((x) => matches(x, where)); return n ? { ...n, members: select?.members ? db.members.filter((m) => m.nodeId === n.id && matches(m, select.members.where || {})).map(withRelations) : undefined } : null; },
    findMany: async ({ where, select }) => db.nodes.filter((n) => matches(n, where)).map((n) => ({
      ...n,
      members: select?.members ? db.members.filter((m) => m.nodeId === n.id && matches(m, select.members.where || {})).map(withRelations) : undefined,
    })),
    update: async ({ where, data }) => Object.assign(db.nodes.find((n) => n.id === where.id), data),
  },
  orgChartMember: {
    findMany: async ({ where, orderBy, distinct }) => {
      let rows = db.members.filter((m) => matches(m, where)).map(withRelations);
      if (orderBy) rows = rows.sort(cmp(orderBy));
      if (distinct) { const seen = new Set(); rows = rows.filter((r) => (seen.has(r[distinct[0]]) ? false : seen.add(r[distinct[0]]))); }
      return rows;
    },
    findFirst: async ({ where }) => { const m = db.members.find((x) => matches(x, where)); return m ? withRelations(m) : null; },
    count: async ({ where }) => db.members.filter((m) => matches(m, where)).length,
    aggregate: async ({ where }) => ({ _max: { sortOrder: db.members.filter((m) => matches(m, where)).reduce((max, m) => Math.max(max, m.sortOrder), -1) } }),
    create: async ({ data }) => {
      if (data.employeeId && db.members.some((m) => m.nodeId === data.nodeId && m.employeeId === data.employeeId && !m.endedAt)) throw new Error("unique violation");
      const row = { id: nid("m"), assignedAt: new Date(), endedAt: null, endReason: null, source: "MANUAL", personName: null, employeeId: null, sortOrder: 0, ...data };
      db.members.push(row); return row;
    },
    update: async ({ where, data }) => Object.assign(db.members.find((m) => m.id === where.id), data),
  },
};

const modulePath = (rel) => path.resolve(__dirname, rel);
require.cache[require.resolve(modulePath("../src/config/database"))] = { id: "db", filename: "db", loaded: true, exports: fake };
const auditPath = require.resolve(modulePath("../src/services/audit.service"));
require.cache[auditPath] = { id: auditPath, filename: auditPath, loaded: true, exports: { logAction: async (entry) => { db.audit.push(entry); return entry; } } };

const lifecycle = require("../src/services/org-chart-lifecycle.service");
const chart = require("../src/services/org-chart.service");

const ORG = "org-1";
const emp = (id, extra = {}) => { const e = { id, organizationId: ORG, firstName: id, lastName: "X", employeeCode: id.toUpperCase(), status: "ACTIVE", deletedAt: null, reportingManagerId: null, avatarUrl: null, designation: null, lastWorkingDay: null, department: null, ...extra }; db.employees.push(e); return e; };
const node = (id, title, parentId = null, extra = {}) => { const n = { id, organizationId: ORG, parentId, title, color: "indigo", note: null, departmentId: null, actingEmployeeId: null, sortOrder: 0, ...extra }; db.nodes.push(n); return n; };
const seat = (nodeId, employeeId, extra = {}) => { const m = { id: nid("m"), nodeId, employeeId, personName: null, sortOrder: 0, assignedAt: new Date(), endedAt: null, endReason: null, source: "MANUAL", ...extra }; db.members.push(m); return m; };
const active = (nodeId) => db.members.filter((m) => m.nodeId === nodeId && !m.endedAt);

beforeEach(() => { Object.keys(db).forEach((k) => { db[k] = []; }); seq = 0; });

describe("org chart lifecycle", () => {
  it("exit completion ends the seat but keeps the role and hierarchy as an open position", async () => {
    emp("ceo"); emp("dev1"); node("n-ceo", "CEO"); node("n-dev", "Developer", "n-ceo");
    seat("n-ceo", "ceo"); seat("n-dev", "dev1");
    const ended = await lifecycle.onExitCompleted({ organizationId: ORG, employeeId: "dev1", exitId: "x1", performedById: "hr-user" });
    assert.equal(ended, 1);
    assert.equal(active("n-dev").length, 0);
    const old = db.members.find((m) => m.employeeId === "dev1");
    assert.match(old.endReason, /^EXIT_COMPLETED/);
    assert.ok(old.endedAt);
    assert.equal(db.nodes.find((n) => n.id === "n-dev").parentId, "n-ceo"); // hierarchy kept
    const rows = await chart.list(ORG);
    const dev = rows.find((n) => n.id === "n-dev");
    assert.equal(dev.isOpen, true);
    assert.equal(dev.title, "Developer");
    const entry = db.history.find((h) => h.action === "ASSIGNMENT_ENDED");
    assert.equal(entry.source, "AUTO");
    assert.equal(entry.performedById, "hr-user");
    assert.deepEqual(entry.previousValue, { role: "Developer", active: true });
    assert.ok(db.audit.some((a) => a.eventType === "ORG_CHART_ASSIGNMENT_ENDED" && a.userId === "hr-user"));
  });

  it("supports several people in one role and only vacates the person who leaves", async () => {
    emp("a"); emp("b"); node("n", "Editor"); seat("n", "a"); seat("n", "b", { sortOrder: 1 });
    await lifecycle.onExitCompleted({ organizationId: ORG, employeeId: "a" });
    const row = (await chart.list(ORG))[0];
    assert.equal(row.isOpen, false);
    assert.deepEqual(row.members.map((m) => m.employeeId), ["b"]);
  });

  it("shows a notice period badge with the last working day, and keeps the person on the chart", async () => {
    emp("a", { status: "NOTICE_PERIOD" }); node("n", "Editor"); seat("n", "a");
    db.exits.push({ id: "e1", organizationId: ORG, employeeId: "a", status: "NOTICE_PERIOD", approvedLastWorkingDate: new Date("2026-12-31") });
    const [row] = await chart.list(ORG);
    assert.equal(row.members[0].inNotice, true);
    assert.equal(new Date(row.members[0].noticeUntil).toISOString().slice(0, 10), "2026-12-31");
  });

  it("reconcile vacates seats of people who left by any route (terminated, inactive, deleted)", async () => {
    emp("t", { status: "TERMINATED" }); emp("d", { deletedAt: new Date() }); emp("ok");
    node("n1", "A"); node("n2", "B"); node("n3", "C");
    seat("n1", "t"); seat("n2", "d"); seat("n3", "ok");
    const rows = await chart.list(ORG);
    assert.equal(rows.find((n) => n.id === "n1").isOpen, true);
    assert.equal(rows.find((n) => n.id === "n2").isOpen, true);
    assert.equal(rows.find((n) => n.id === "n3").isOpen, false);
    assert.equal(db.members.filter((m) => m.endReason === "EMPLOYEE_LEFT").length, 2);
  });

  it("rehire restores the earlier seats once and never duplicates them", async () => {
    emp("old", { status: "TERMINATED" }); emp("new");
    node("n", "Editor"); seat("n", "old");
    db.exits.push({ id: "11111111-1111-1111-1111-111111111111", organizationId: ORG, employeeId: "old", status: "SETTLED" });
    await lifecycle.onExitCompleted({ organizationId: ORG, employeeId: "old", exitId: "x" });
    const notes = "Rehire of OLD. [rehire:11111111-1111-1111-1111-111111111111]";
    assert.equal(await lifecycle.onRehire({ organizationId: ORG, newEmployeeId: "new", hrNotes: notes }), 1);
    assert.equal(await lifecycle.onRehire({ organizationId: ORG, newEmployeeId: "new", hrNotes: notes }), 0);
    assert.deepEqual(active("n").map((m) => m.employeeId), ["new"]);
    assert.equal(db.members.filter((m) => m.employeeId === "old").length, 1); // history row kept
    assert.equal(await lifecycle.onRehire({ organizationId: ORG, newEmployeeId: "new", hrNotes: "no marker" }), 0);
  });

  it("rehire ignores an exit that belongs to another company", async () => {
    emp("old", { status: "TERMINATED" }); emp("new"); node("n", "Editor"); seat("n", "old", { endedAt: new Date(), endReason: "EXIT_COMPLETED" });
    db.exits.push({ id: "22222222-2222-2222-2222-222222222222", organizationId: "other-org", employeeId: "old", status: "SETTLED" });
    assert.equal(await lifecycle.onRehire({ organizationId: ORG, newEmployeeId: "new", hrNotes: "[rehire:22222222-2222-2222-2222-222222222222]" }), 0);
  });

  it("approved reporting manager change moves a sole-holder box under the manager's box", async () => {
    emp("m1"); emp("m2"); emp("w", { reportingManagerId: "m1" });
    node("p1", "Head 1"); node("p2", "Head 2"); node("pw", "Worker", "p1");
    seat("p1", "m1"); seat("p2", "m2"); seat("pw", "w");
    const n = await lifecycle.onReportingManagerChanged({ organizationId: ORG, employeeId: "w", previousManagerId: "m1", newManagerId: "m2", performedById: "hr" });
    assert.equal(n, 1);
    assert.equal(db.nodes.find((x) => x.id === "pw").parentId, "p2");
    const h = db.history.find((x) => x.action === "REPORTING_SYNCED");
    assert.equal(h.previousValue.parentId, "p1");
    assert.equal(h.newValue.parentId, "p2");
  });

  it("does not move a shared box, or a box whose manager has no seat, and records why", async () => {
    emp("m2"); emp("w1"); emp("w2"); emp("lonely"); emp("nomgr");
    node("p2", "Head"); node("shared", "Shared", null); node("solo", "Solo", null);
    seat("p2", "m2"); seat("shared", "w1"); seat("shared", "w2", { sortOrder: 1 }); seat("solo", "lonely");
    await lifecycle.onReportingManagerChanged({ organizationId: ORG, employeeId: "w1", previousManagerId: null, newManagerId: "m2" });
    await lifecycle.onReportingManagerChanged({ organizationId: ORG, employeeId: "lonely", previousManagerId: null, newManagerId: "nomgr" });
    assert.equal(db.nodes.find((n) => n.id === "shared").parentId, null);
    assert.equal(db.nodes.find((n) => n.id === "solo").parentId, null);
    assert.equal(db.history.filter((h) => h.action === "REPORTING_SYNC_SKIPPED").length, 2);
  });

  it("never moves a box beneath one of its own descendants", async () => {
    emp("boss"); emp("sub"); node("nb", "Boss"); node("ns", "Sub", "nb"); seat("nb", "boss"); seat("ns", "sub");
    await lifecycle.onReportingManagerChanged({ organizationId: ORG, employeeId: "boss", previousManagerId: null, newManagerId: "sub" });
    assert.equal(db.nodes.find((n) => n.id === "nb").parentId, null);
    assert.equal(db.history.at(-1).action, "REPORTING_SYNC_SKIPPED");
  });

  it("blocks circular reporting lines and managers from another company", async () => {
    emp("a"); emp("b", { reportingManagerId: "a" }); emp("c", { reportingManagerId: "b" }); emp("x", { organizationId: "other-org" });
    await assert.rejects(lifecycle.assertValidReportingManager(fake, ORG, "a", "c"), /circular/);
    await assert.rejects(lifecycle.assertValidReportingManager(fake, ORG, "a", "a"), /themselves/);
    await assert.rejects(lifecycle.assertValidReportingManager(fake, ORG, "a", "x"), /not found/);
    await assert.doesNotReject(lifecycle.assertValidReportingManager(fake, ORG, "c", "a"));
    await assert.doesNotReject(lifecycle.assertValidReportingManager(fake, ORG, "a", null));
  });

  it("HR can hand a leaving manager's team to someone else (permanent transfer)", async () => {
    emp("boss", { status: "TERMINATED" }); emp("heir"); emp("r1", { reportingManagerId: "boss" }); emp("r2", { reportingManagerId: "boss" });
    node("nb", "Lead"); node("n1", "R1", "nb"); node("nh", "Heir"); seat("nb", "boss", { endedAt: new Date(), endReason: "EXIT_COMPLETED" }); seat("n1", "r1"); seat("nh", "heir");
    const res = await lifecycle.transferResponsibilities(ORG, { id: "hr" }, { fromEmployeeId: "boss", toEmployeeId: "heir", mode: "PERMANENT", reason: "Manager left" });
    assert.equal(res.moved, 2);
    assert.equal(db.employees.find((e) => e.id === "r1").reportingManagerId, "heir");
    assert.equal(db.employees.find((e) => e.id === "r2").reportingManagerId, "heir");
    assert.equal(db.nodes.find((n) => n.id === "n1").parentId, "nh"); // chart follows the reporting line
    assert.equal(db.history.filter((h) => h.action === "REPORTING_TRANSFERRED").length, 2);
    assert.ok(db.audit.some((a) => a.eventType === "ORG_CHART_REPORTING_TRANSFERRED" && a.userId === "hr"));
  });

  it("refuses a transfer that would create a reporting loop, and changes nothing", async () => {
    emp("boss"); emp("r1", { reportingManagerId: "boss" }); emp("deep", { reportingManagerId: "r1" });
    await assert.rejects(lifecycle.transferResponsibilities(ORG, { id: "hr" }, { fromEmployeeId: "boss", toEmployeeId: "deep", mode: "PERMANENT" }), (e) => e.statusCode === 409);
    assert.equal(db.employees.find((e) => e.id === "r1").reportingManagerId, "boss");
  });

  it("an acting manager is recorded on the leaving manager's box and cleared if they leave too", async () => {
    emp("boss"); emp("acting"); node("nb", "Lead"); seat("nb", "boss");
    await lifecycle.transferResponsibilities(ORG, { id: "hr" }, { fromEmployeeId: "boss", toEmployeeId: "acting", mode: "ACTING" });
    assert.equal(db.nodes[0].actingEmployeeId, "acting");
    assert.equal((await chart.list(ORG))[0].actingEmployeeId, "acting");
    await lifecycle.onExitCompleted({ organizationId: ORG, employeeId: "acting" });
    assert.equal(db.nodes[0].actingEmployeeId, null);
  });

  it("rejects transfers across companies or to people who are not active", async () => {
    emp("boss"); emp("far", { organizationId: "other-org" }); emp("gone", { status: "TERMINATED" });
    for (const to of ["far", "gone", "missing"]) {
      await assert.rejects(lifecycle.transferResponsibilities(ORG, { id: "hr" }, { fromEmployeeId: "boss", toEmployeeId: to, mode: "PERMANENT" }), (e) => e.statusCode === 404);
    }
    await assert.rejects(lifecycle.transferResponsibilities(ORG, { id: "hr" }, { fromEmployeeId: "boss", toEmployeeId: "boss", mode: "ACTING" }), /different/);
  });

  it("manual edits end removed people instead of deleting them, and only accept active employees of this company", async () => {
    emp("a"); emp("b"); emp("gone", { status: "TERMINATED" }); emp("far", { organizationId: "other-org" });
    node("n", "Editor"); seat("n", "a");
    // employee.count is used by readMembers
    fake.employee.count = async ({ where }) => db.employees.filter((e) => matches(e, where)).length;
    await chart.update(ORG, "n", { members: [{ employeeId: "b" }] }, { id: "hr" }).catch((e) => { throw e; });
    assert.equal(db.members.find((m) => m.employeeId === "a").endReason, "MANUAL_REMOVED");
    assert.deepEqual(active("n").map((m) => m.employeeId), ["b"]);
    await assert.rejects(chart.update(ORG, "n", { members: [{ employeeId: "gone" }] }, { id: "hr" }), /active employees/);
    await assert.rejects(chart.update(ORG, "n", { members: [{ employeeId: "far" }] }, { id: "hr" }), /active employees/);
    assert.ok(db.history.some((h) => h.action === "ASSIGNMENT_ADDED" && h.performedById === "hr"));
  });

  it("deleting a role keeps a history snapshot", async () => {
    emp("a"); node("n", "Editor"); seat("n", "a");
    fake.orgChartNode.deleteMany = async ({ where }) => { const before = db.nodes.length; db.nodes = db.nodes.filter((n) => !matches(n, where)); return { count: before - db.nodes.length }; };
    await chart.remove(ORG, "n", { id: "hr" });
    assert.equal(db.nodes.length, 0);
    assert.deepEqual(db.history.find((h) => h.action === "ROLE_DELETED").previousValue.assigned, ["a"]);
  });
});
