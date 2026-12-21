const prisma = require("../config/database");
const { employeeAvatarUrl } = require("../utils/privateMediaUrls");

const COLORS = ["indigo", "violet", "sky", "emerald", "amber", "rose", "slate"];
const MAX_NODES = 300;

const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

const clean = (value, max) => {
  const text = String(value ?? "").trim();
  return text ? text.slice(0, max) : null;
};

const nodeSelect = {
  id: true,
  parentId: true,
  title: true,
  color: true,
  note: true,
  sortOrder: true,
  members: {
    orderBy: { sortOrder: "asc" },
    select: {
      id: true,
      employeeId: true,
      personName: true,
      employee: { select: { id: true, firstName: true, lastName: true, avatarUrl: true, avatarStorageKey: true, designation: true, deletedAt: true, department: { select: { name: true } } } },
    },
  },
};

const shape = (node) => ({
  ...node,
  members: node.members
    // A linked employee who has since left is dropped rather than shown as a ghost.
    .filter((m) => !(m.employee && m.employee.deletedAt))
    .map((m) => {
      const name = m.employee ? [m.employee.firstName, m.employee.lastName].filter(Boolean).join(" ") : m.personName;
      return {
        id: m.id,
        employeeId: m.employeeId,
        name: name || null,
        // Private photos must go through the authenticated avatar endpoint; the raw storage URL answers 401.
        avatarUrl: m.employee ? employeeAvatarUrl(m.employee) : null,
        designation: m.employee?.designation || null,
        department: m.employee?.department?.name || null,
      };
    }),
});

const list = async (organizationId) => {
  const rows = await prisma.orgChartNode.findMany({
    where: { organizationId },
    select: nodeSelect,
    orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
  });
  return rows.map(shape);
};

// People on a box: [{ employeeId } | { personName }]. Employees must belong to this company.
const readMembers = async (organizationId, raw) => {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw fail("People must be a list");
  if (raw.length > 12) throw fail("A box can hold up to 12 people");
  const rows = [];
  const seen = new Set();
  for (const item of raw) {
    const employeeId = item?.employeeId || null;
    const personName = employeeId ? null : clean(item?.personName, 80);
    if (!employeeId && !personName) continue;
    if (employeeId) {
      if (seen.has(employeeId)) continue;
      seen.add(employeeId);
    }
    rows.push({ employeeId, personName });
  }
  const ids = rows.map((r) => r.employeeId).filter(Boolean);
  if (ids.length) {
    const found = await prisma.employee.count({ where: { id: { in: ids }, organizationId, deletedAt: null } });
    if (found !== ids.length) throw fail("One of the selected employees was not found in this company");
  }
  return rows.map((r, index) => ({ ...r, sortOrder: index }));
};

const validateParent = async (organizationId, parentId, selfId) => {
  if (!parentId) return null;
  if (parentId === selfId) throw fail("A box cannot sit under itself");
  const parent = await prisma.orgChartNode.findFirst({ where: { id: parentId, organizationId }, select: { id: true, parentId: true } });
  if (!parent) throw fail("The parent box was not found");
  if (selfId) {
    // Walk up from the new parent: reaching this box means the move would create a loop.
    let cursor = parent;
    for (let i = 0; cursor && i < MAX_NODES; i += 1) {
      if (cursor.id === selfId) throw fail("A box cannot be moved under one of its own team members");
      cursor = cursor.parentId ? await prisma.orgChartNode.findFirst({ where: { id: cursor.parentId, organizationId }, select: { id: true, parentId: true } }) : null;
    }
  }
  return parent.id;
};

const readInput = (body, { partial = false } = {}) => {
  const data = {};
  if (!partial || body.title !== undefined) {
    const title = clean(body.title, 80);
    if (!title) throw fail("Role / title is required");
    data.title = title;
  }
  if (body.note !== undefined) data.note = clean(body.note, 300);
  if (body.color !== undefined) {
    if (!COLORS.includes(body.color)) throw fail("Unknown colour");
    data.color = body.color;
  }
  return data;
};

const create = async (organizationId, body) => {
  const data = readInput(body);
  const count = await prisma.orgChartNode.count({ where: { organizationId } });
  if (count >= MAX_NODES) throw fail(`A company chart can hold up to ${MAX_NODES} boxes`);
  data.parentId = await validateParent(organizationId, body.parentId || null, null);
  const members = (await readMembers(organizationId, body.members)) || [];
  const last = await prisma.orgChartNode.aggregate({ where: { organizationId, parentId: data.parentId }, _max: { sortOrder: true } });
  const created = await prisma.orgChartNode.create({
    data: { ...data, organizationId, sortOrder: (last._max.sortOrder ?? -1) + 1, members: { create: members } },
    select: nodeSelect,
  });
  return shape(created);
};

const update = async (organizationId, id, body) => {
  const existing = await prisma.orgChartNode.findFirst({ where: { id, organizationId }, select: { id: true } });
  if (!existing) throw fail("Box not found", 404);
  const data = readInput(body, { partial: true });
  if (body.parentId !== undefined) data.parentId = await validateParent(organizationId, body.parentId || null, id);
  const members = await readMembers(organizationId, body.members);
  if (members !== undefined) data.members = { deleteMany: {}, create: members };
  const updated = await prisma.orgChartNode.update({ where: { id }, data, select: nodeSelect });
  return shape(updated);
};

// Deleting a box deletes the boxes under it too (database cascade); the UI warns first.
const remove = async (organizationId, id) => {
  const result = await prisma.orgChartNode.deleteMany({ where: { id, organizationId } });
  if (!result.count) throw fail("Box not found", 404);
};

module.exports = { list, create, update, remove, COLORS };
