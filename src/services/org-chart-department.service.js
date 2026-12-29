// Puts people on the company chart under their department, so HR does not have to add every new joiner by hand.
// Manual seats are never touched: anyone already on the chart is left exactly where they are.
const prisma = require("../config/database");
const lifecycle = require("./org-chart-lifecycle.service");

const SOURCE = "AUTO_DEPARTMENT";
const MAX_NODES = 300;
const MAX_MEMBERS = 40;
const ADMIN_ROLES = ["SUPER_ADMIN", "COMPANY_ADMIN"];

const same = (a, b) => String(a || "").trim().toLowerCase() === String(b || "").trim().toLowerCase();

async function loadChart(organizationId) {
  const rows = await prisma.orgChartNode.findMany({
    where: { organizationId },
    select: {
      id: true, parentId: true, title: true, departmentId: true,
      members: { where: { endedAt: null }, select: { employeeId: true, sortOrder: true, employee: { select: { departmentId: true } } } },
    },
    orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
  });
  return rows;
}

/** Boxes that belong to a department: linked to it, named after it, or staffed only by its people. */
function boxesOf(chart, department) {
  const linked = chart.filter((n) => n.departmentId === department.id || (!n.departmentId && same(n.title, department.name)));
  if (linked.length) return linked;
  return chart.filter((n) => !n.departmentId && n.members.length && n.members.every((m) => m.employee?.departmentId === department.id));
}

async function addBox(organizationId, chart, { title, parentId, departmentId }, performedById, entries) {
  if (chart.length >= MAX_NODES) return null;
  const sortOrder = chart.filter((n) => n.parentId === parentId).length;
  const created = await prisma.orgChartNode.create({ data: { organizationId, title: title.slice(0, 80), parentId, departmentId, sortOrder }, select: { id: true } });
  const node = { id: created.id, parentId, title: title.slice(0, 80), departmentId, members: [] };
  chart.push(node);
  const entry = { organizationId, nodeId: node.id, action: "ROLE_CREATED", source: "AUTO", newValue: { title: node.title, parentId, departmentId }, reason: "DEPARTMENT_PLACEMENT", performedById };
  await lifecycle.record(prisma, entry);
  entries.push(entry);
  return node;
}

/** The box for this person's job inside their department, creating the department and job boxes when missing. */
async function boxFor(organizationId, chart, department, designation, performedById, entries) {
  const boxes = boxesOf(chart, department);
  const title = String(designation || "").trim() || `${department.name} team`;
  const match = boxes.find((n) => same(n.title, title) && n.members.length < MAX_MEMBERS);
  if (match) return match;

  const inside = new Set(boxes.map((n) => n.id));
  let top = boxes.find((n) => !inside.has(n.parentId));
  if (!top) {
    const roots = chart.filter((n) => !n.parentId);
    top = await addBox(organizationId, chart, { title: department.name, parentId: roots.length === 1 ? roots[0].id : null, departmentId: department.id }, performedById, entries);
  }
  return top && addBox(organizationId, chart, { title, parentId: top.id, departmentId: department.id }, performedById, entries);
}

/** Seats the given employees (or everyone working, when no ids are given) who are not on the chart yet. */
async function place(organizationId, { employeeIds, performedById = null } = {}) {
  const employees = await prisma.employee.findMany({
    where: { organizationId, deletedAt: null, status: { in: lifecycle.LIVE_STATUSES }, ...(employeeIds ? { id: { in: employeeIds } } : {}) },
    select: { id: true, designation: true, departmentId: true, department: { select: { id: true, name: true } }, user: { select: { role: true } } },
    orderBy: { createdAt: "asc" },
  });
  const chart = await loadChart(organizationId);
  const seated = new Set(chart.flatMap((n) => n.members.map((m) => m.employeeId)));
  const entries = [];
  const result = { added: 0, withoutDepartment: 0, chartFull: 0 };

  for (const employee of employees) {
    if (seated.has(employee.id) || ADMIN_ROLES.includes(employee.user?.role)) continue;
    if (!employee.department) {
      result.withoutDepartment += 1;
      continue;
    }
    const node = await boxFor(organizationId, chart, employee.department, employee.designation, performedById, entries);
    if (!node) {
      result.chartFull += 1;
      continue;
    }
    const sortOrder = node.members.reduce((max, m) => Math.max(max, m.sortOrder ?? 0), -1) + 1;
    await prisma.orgChartMember.create({ data: { nodeId: node.id, employeeId: employee.id, sortOrder, source: SOURCE } });
    node.members.push({ employeeId: employee.id, sortOrder, employee: { departmentId: employee.departmentId } });
    seated.add(employee.id);
    const entry = { organizationId, nodeId: node.id, employeeId: employee.id, action: "ASSIGNMENT_ADDED", source: "AUTO", previousValue: { active: false }, newValue: { role: node.title, active: true }, reason: "DEPARTMENT_PLACEMENT", performedById };
    await lifecycle.record(prisma, entry);
    entries.push(entry);
    result.added += 1;
  }
  await lifecycle.flushAudit(organizationId, entries);
  return result;
}

/** For joining and editing flows: the chart is secondary, so a failure here never blocks them. */
async function placeSafely(organizationId, employeeIds, performedById = null) {
  if (!employeeIds?.length) return;
  try {
    await place(organizationId, { employeeIds, performedById });
  } catch (error) {
    console.warn("[OrgChart] department placement failed:", error.message);
  }
}

/** Department changed: move a seat that was placed automatically. Seats HR arranged by hand stay. */
async function moveSafely(organizationId, employeeId, performedById = null) {
  try {
    const seats = await prisma.orgChartMember.findMany({
      where: { employeeId, endedAt: null, source: SOURCE, node: { organizationId } },
      select: { id: true, nodeId: true, node: { select: { title: true } } },
    });
    const entries = [];
    for (const seat of seats) {
      await prisma.orgChartMember.update({ where: { id: seat.id }, data: { endedAt: new Date(), endReason: "DEPARTMENT_CHANGED" } });
      const entry = { organizationId, nodeId: seat.nodeId, employeeId, action: "ASSIGNMENT_ENDED", source: "AUTO", previousValue: { role: seat.node.title, active: true }, newValue: { role: seat.node.title, active: false }, reason: "DEPARTMENT_CHANGED", performedById };
      await lifecycle.record(prisma, entry);
      entries.push(entry);
    }
    await lifecycle.flushAudit(organizationId, entries);
  } catch (error) {
    console.warn("[OrgChart] department move failed:", error.message);
    return;
  }
  await placeSafely(organizationId, [employeeId], performedById);
}

module.exports = { place, placeSafely, moveSafely };
