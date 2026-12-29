const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma, installModule } = require("./helpers/mockPrisma");

let nodes;
let members;
let employees;

const withMembers = (node) => ({
  ...node,
  members: members.filter((m) => m.nodeId === node.id && !m.endedAt).map((m) => ({ ...m, employee: employees.find((e) => e.id === m.employeeId) })),
});

mockPrisma({
  employee: { findMany: async ({ where }) => employees.filter((e) => !where.id || where.id.in.includes(e.id)) },
  orgChartNode: {
    findMany: async () => nodes.map(withMembers),
    create: async ({ data }) => {
      const row = { id: `n${nodes.length + 1}`, ...data };
      nodes.push(row);
      return row;
    },
  },
  orgChartMember: {
    create: async ({ data }) => { members.push({ id: `m${members.length + 1}`, endedAt: null, ...data }); },
    findMany: async ({ where }) => members
      .filter((m) => m.employeeId === where.employeeId && !m.endedAt && m.source === where.source)
      .map((m) => ({ ...m, node: nodes.find((n) => n.id === m.nodeId) })),
    update: async ({ where, data }) => Object.assign(members.find((m) => m.id === where.id), data),
  },
  orgChartHistory: { create: async () => ({}) },
});
installModule(require.resolve("../src/services/audit.service"), { logAction: async () => {} });

const chart = require("../src/services/org-chart-department.service");

const marketing = { id: "d1", name: "Digital Marketing" };
const tech = { id: "d2", name: "Technology" };
const person = (id, department, designation = "Executive") => ({
  id, designation, department, departmentId: department?.id || null, user: { role: "EMPLOYEE" },
});
const titleOf = (employeeId) => nodes.find((n) => n.id === members.find((m) => m.employeeId === employeeId && !m.endedAt).nodeId);

beforeEach(() => {
  nodes = [{ id: "n1", parentId: null, title: "CEO", departmentId: null }];
  members = [];
  employees = [];
});

describe("placing people by department", () => {
  it("builds the department and job boxes once, then reuses them", async () => {
    employees = [person("a", marketing), person("b", marketing), person("c", tech)];
    const result = await chart.place("org-1");
    assert.equal(result.added, 3);
    assert.equal(titleOf("a").id, titleOf("b").id);
    assert.notEqual(titleOf("a").id, titleOf("c").id);
    const department = nodes.find((n) => n.id === titleOf("a").parentId);
    assert.equal(department.title, "Digital Marketing");
    assert.equal(department.parentId, "n1");
    assert.equal((await chart.place("org-1")).added, 0);
  });

  it("uses a box HR already named after the department and reports people without one", async () => {
    nodes.push({ id: "n2", parentId: "n1", title: "digital marketing", departmentId: null });
    employees = [person("a", marketing), person("x", null)];
    const result = await chart.place("org-1");
    assert.equal(titleOf("a").parentId, "n2");
    assert.equal(result.withoutDepartment, 1);
  });

  it("moves an automatic seat on a department change but never a manual one", async () => {
    employees = [person("a", marketing), person("b", marketing)];
    members.push({ id: "m0", nodeId: "n1", employeeId: "b", endedAt: null, source: "MANUAL" });
    await chart.place("org-1");
    employees = [person("a", tech), person("b", tech)];
    await chart.moveSafely("org-1", "a");
    await chart.moveSafely("org-1", "b");
    assert.equal(titleOf("a").departmentId, "d2");
    assert.equal(titleOf("b").id, "n1");
  });
});
