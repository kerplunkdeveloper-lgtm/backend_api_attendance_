const prisma = require("../config/database");
const { employeeAvatarUrl } = require("../utils/privateMediaUrls");
const lifecycle = require("./org-chart-lifecycle.service");

const COLORS = ["indigo", "violet", "sky", "emerald", "amber", "rose", "slate"];
const MAX_NODES = 300;
const MAX_MEMBERS = 40;

const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

const clean = (value, max) => {
  const text = String(value ?? "").trim();
  return text ? text.slice(0, max) : null;
};

const fullName = (e) => (e ? [e.firstName, e.lastName].filter(Boolean).join(" ") : null);

const nodeSelect = {
  id: true,
  parentId: true,
  title: true,
  color: true,
  note: true,
  departmentId: true,
  actingEmployeeId: true,
  sortOrder: true,
  members: {
    where: { endedAt: null },
    orderBy: { sortOrder: "asc" },
    select: {
      id: true,
      employeeId: true,
      personName: true,
      label: true,
      assignedAt: true,
      source: true,
      employee: {
        select: {
          id: true, firstName: true, lastName: true, employeeCode: true, avatarUrl: true, avatarStorageKey: true,
          designation: true, status: true, deletedAt: true, lastWorkingDay: true, department: { select: { name: true } },
        },
      },
    },
  },
};

// Only people who are still employed hold a seat on the chart. Free-typed names have no employment record.
const isEligible = (m) => !m.employee || (!m.employee.deletedAt && lifecycle.LIVE_STATUSES.includes(m.employee.status));

const shapeAll = async (organizationId, rows) => {
  const noticeIds = rows.flatMap((n) => n.members).filter((m) => m.employee?.status === "NOTICE_PERIOD").map((m) => m.employeeId);
  const [exits, departments, actingEmployees] = await Promise.all([
    noticeIds.length
      ? prisma.employeeExit.findMany({ where: { organizationId, employeeId: { in: noticeIds }, status: "NOTICE_PERIOD" }, select: { employeeId: true, approvedLastWorkingDate: true } })
      : [],
    prisma.department.findMany({ where: { organizationId }, select: { id: true, name: true } }),
    (() => {
      const ids = [...new Set(rows.map((n) => n.actingEmployeeId).filter(Boolean))];
      return ids.length ? prisma.employee.findMany({ where: { id: { in: ids }, organizationId }, select: { id: true, firstName: true, lastName: true } }) : [];
    })(),
  ]);
  const noticeEnd = new Map(exits.map((e) => [e.employeeId, e.approvedLastWorkingDate]));
  const deptName = new Map(departments.map((d) => [d.id, d.name]));
  const actingName = new Map(actingEmployees.map((e) => [e.id, fullName(e)]));

  return rows.map((node) => {
    const members = node.members.filter(isEligible).map((m) => {
      const inNotice = m.employee?.status === "NOTICE_PERIOD";
      return {
        id: m.id,
        employeeId: m.employeeId,
        name: (m.employee ? fullName(m.employee) : m.personName) || null,
        label: m.label || null,
        employeeCode: m.employee?.employeeCode || null,
        // Private photos must go through the authenticated avatar endpoint; the raw storage URL answers 401.
        avatarUrl: m.employee ? employeeAvatarUrl(m.employee) : null,
        designation: m.employee?.designation || null,
        department: m.employee?.department?.name || null,
        inNotice,
        noticeUntil: inNotice ? noticeEnd.get(m.employeeId) || m.employee.lastWorkingDay || null : null,
        assignedAt: m.assignedAt,
      };
    });
    const derivedDept = members.find((m) => m.department)?.department || null;
    return {
      id: node.id,
      parentId: node.parentId,
      title: node.title,
      color: node.color,
      note: node.note,
      sortOrder: node.sortOrder,
      departmentId: node.departmentId,
      departmentName: (node.departmentId && deptName.get(node.departmentId)) || derivedDept,
      members,
      // A role with nobody assigned stays on the chart as an open position.
      isOpen: members.length === 0,
      actingEmployeeId: node.actingEmployeeId,
      actingName: node.actingEmployeeId ? actingName.get(node.actingEmployeeId) || null : null,
    };
  });
};

const list = async (organizationId) => {
  // Self-heal: anyone who has left by any route loses their seat before the chart is drawn.
  try { await lifecycle.reconcile(organizationId); } catch (error) { console.warn("[OrgChart] reconcile failed:", error.message); }
  const rows = await prisma.orgChartNode.findMany({
    where: { organizationId },
    select: nodeSelect,
    orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
  });
  return shapeAll(organizationId, rows);
};

// People wanted on a box: [{ employeeId } | { personName }]. Employees must be active people of this company.
const readMembers = async (db, organizationId, raw) => {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw fail("People must be a list");
  if (raw.length > MAX_MEMBERS) throw fail(`A box can hold up to ${MAX_MEMBERS} people`);
  const rows = [];
  const seen = new Set();
  for (const item of raw) {
    const employeeId = item?.employeeId || null;
    const personName = employeeId ? null : clean(item?.personName, 80);
    if (!employeeId && !personName) continue;
    const key = employeeId || `name:${personName.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ employeeId, personName, label: clean(item?.label, 40) });
  }
  const ids = rows.map((r) => r.employeeId).filter(Boolean);
  if (ids.length) {
    const found = await db.employee.count({ where: { id: { in: ids }, organizationId, deletedAt: null, status: { in: lifecycle.LIVE_STATUSES } } });
    if (found !== ids.length) throw fail("Only active employees of this company can be placed on the chart");
  }
  return rows;
};

const validateParent = async (db, organizationId, parentId, selfId) => {
  if (!parentId) return null;
  if (parentId === selfId) throw fail("A box cannot sit under itself");
  const parent = await db.orgChartNode.findFirst({ where: { id: parentId, organizationId }, select: { id: true, parentId: true } });
  if (!parent) throw fail("The parent box was not found");
  if (selfId) {
    // Walk up from the new parent: reaching this box means the move would create a loop.
    let cursor = parent;
    for (let i = 0; cursor && i < MAX_NODES; i += 1) {
      if (cursor.id === selfId) throw fail("A box cannot be moved under one of its own team members");
      cursor = cursor.parentId ? await db.orgChartNode.findFirst({ where: { id: cursor.parentId, organizationId }, select: { id: true, parentId: true } }) : null;
    }
  }
  return parent.id;
};

const readDepartment = async (db, organizationId, value) => {
  if (value === undefined) return undefined;
  if (!value) return null;
  const dept = await db.department.findFirst({ where: { id: String(value), organizationId }, select: { id: true } });
  if (!dept) throw fail("The selected department was not found in this company");
  return dept.id;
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

// Replaces a box's people with the wanted list, ending (not deleting) whoever is no longer there.
const applyMembers = async (tx, { organizationId, nodeId, title, wanted, actorId, entries }) => {
  const current = await tx.orgChartMember.findMany({ where: { nodeId, endedAt: null }, select: { id: true, employeeId: true, personName: true, label: true } });
  const keyOf = (m) => m.employeeId || `name:${String(m.personName || "").toLowerCase()}`;
  const wantedKeys = new Map(wanted.map((w, index) => [keyOf(w), index]));
  const now = new Date();
  for (const row of current) {
    if (wantedKeys.has(keyOf(row))) continue;
    await tx.orgChartMember.update({ where: { id: row.id }, data: { endedAt: now, endReason: "MANUAL_REMOVED" } });
    const entry = { organizationId, nodeId, employeeId: row.employeeId, action: "ASSIGNMENT_ENDED", source: "MANUAL", previousValue: { role: title, person: row.personName || null, active: true }, newValue: { active: false, endReason: "MANUAL_REMOVED" }, performedById: actorId };
    await lifecycle.record(tx, entry);
    entries.push(entry);
  }
  const currentKeys = new Map(current.map((m) => [keyOf(m), m]));
  for (const [key, index] of wantedKeys) {
    const existing = currentKeys.get(key);
    if (existing) {
      const label = wanted[index].label || null;
      await tx.orgChartMember.update({ where: { id: existing.id }, data: { sortOrder: index, label } });
      if ((existing.label || null) !== label) {
        const entry = { organizationId, nodeId, employeeId: existing.employeeId, action: "LABEL_CHANGED", source: "MANUAL", previousValue: { label: existing.label || null }, newValue: { label }, performedById: actorId };
        await lifecycle.record(tx, entry);
        entries.push(entry);
      }
      continue;
    }
    const w = wanted[index];
    await tx.orgChartMember.create({ data: { nodeId, employeeId: w.employeeId, personName: w.personName, label: w.label || null, sortOrder: index, source: "MANUAL" } });
    const entry = { organizationId, nodeId, employeeId: w.employeeId, action: "ASSIGNMENT_ADDED", source: "MANUAL", previousValue: { active: false }, newValue: { role: title, person: w.personName || null, label: w.label || null, active: true }, performedById: actorId };
    await lifecycle.record(tx, entry);
    entries.push(entry);
  }
};

const loadShaped = async (organizationId, id) => {
  const row = await prisma.orgChartNode.findFirst({ where: { id, organizationId }, select: nodeSelect });
  return (await shapeAll(organizationId, [row]))[0];
};

const create = async (organizationId, body, actor = {}) => {
  const entries = [];
  const created = await prisma.$transaction(async (tx) => {
    const data = readInput(body);
    const count = await tx.orgChartNode.count({ where: { organizationId } });
    if (count >= MAX_NODES) throw fail(`A company chart can hold up to ${MAX_NODES} boxes`);
    data.parentId = await validateParent(tx, organizationId, body.parentId || null, null);
    const departmentId = await readDepartment(tx, organizationId, body.departmentId);
    if (departmentId !== undefined) data.departmentId = departmentId;
    const wanted = (await readMembers(tx, organizationId, body.members)) || [];
    const last = await tx.orgChartNode.aggregate({ where: { organizationId, parentId: data.parentId }, _max: { sortOrder: true } });
    const node = await tx.orgChartNode.create({ data: { ...data, organizationId, sortOrder: (last._max.sortOrder ?? -1) + 1 }, select: { id: true } });
    const entry = { organizationId, nodeId: node.id, action: "ROLE_CREATED", source: "MANUAL", newValue: { title: data.title, parentId: data.parentId, departmentId: data.departmentId || null }, performedById: actor.id };
    await lifecycle.record(tx, entry);
    entries.push(entry);
    await applyMembers(tx, { organizationId, nodeId: node.id, title: data.title, wanted, actorId: actor.id, entries });
    return node;
  });
  await lifecycle.flushAudit(organizationId, entries);
  return loadShaped(organizationId, created.id);
};

const update = async (organizationId, id, body, actor = {}) => {
  const entries = [];
  await prisma.$transaction(async (tx) => {
    const existing = await tx.orgChartNode.findFirst({ where: { id, organizationId }, select: { id: true, title: true, color: true, note: true, parentId: true, departmentId: true } });
    if (!existing) throw fail("Box not found", 404);
    const data = readInput(body, { partial: true });
    if (body.parentId !== undefined) data.parentId = await validateParent(tx, organizationId, body.parentId || null, id);
    const departmentId = await readDepartment(tx, organizationId, body.departmentId);
    if (departmentId !== undefined) data.departmentId = departmentId;
    const wanted = await readMembers(tx, organizationId, body.members);
    if (Object.keys(data).length) {
      await tx.orgChartNode.update({ where: { id }, data });
      const previous = {}; const next = {};
      for (const key of Object.keys(data)) { if (data[key] !== existing[key]) { previous[key] = existing[key]; next[key] = data[key]; } }
      if (Object.keys(next).length) {
        const entry = { organizationId, nodeId: id, action: "ROLE_UPDATED", source: "MANUAL", previousValue: previous, newValue: next, performedById: actor.id };
        await lifecycle.record(tx, entry);
        entries.push(entry);
      }
    }
    if (wanted !== undefined) await applyMembers(tx, { organizationId, nodeId: id, title: data.title || existing.title, wanted, actorId: actor.id, entries });
  });
  await lifecycle.flushAudit(organizationId, entries);
  return loadShaped(organizationId, id);
};

// Deleting a box deletes the boxes under it too (database cascade); the UI warns first. History keeps a snapshot.
const remove = async (organizationId, id, actor = {}) => {
  const entries = [];
  await prisma.$transaction(async (tx) => {
    const node = await tx.orgChartNode.findFirst({ where: { id, organizationId }, select: { id: true, title: true, parentId: true } });
    if (!node) throw fail("Box not found", 404);
    const seats = await tx.orgChartMember.findMany({ where: { nodeId: id, endedAt: null, employeeId: { not: null } }, select: { employeeId: true } });
    const entry = { organizationId, nodeId: id, action: "ROLE_DELETED", source: "MANUAL", previousValue: { title: node.title, parentId: node.parentId, assigned: seats.map((s) => s.employeeId) }, performedById: actor.id };
    await lifecycle.record(tx, entry);
    entries.push(entry);
    await tx.orgChartNode.deleteMany({ where: { id, organizationId } });
  });
  await lifecycle.flushAudit(organizationId, entries);
};

// Quick edit of one person's title on the chart (the rest of their profile is edited through the employee API).
const updateMemberLabel = async (organizationId, memberId, body, actor = {}) => {
  const entries = [];
  await prisma.$transaction(async (tx) => {
    const member = await tx.orgChartMember.findFirst({ where: { id: memberId, endedAt: null, node: { organizationId } }, select: { id: true, nodeId: true, employeeId: true, label: true } });
    if (!member) throw fail("Person not found on the chart", 404);
    const label = clean(body?.label, 40);
    if ((member.label || null) === label) return;
    await tx.orgChartMember.update({ where: { id: member.id }, data: { label } });
    const entry = { organizationId, nodeId: member.nodeId, employeeId: member.employeeId, action: "LABEL_CHANGED", source: "MANUAL", previousValue: { label: member.label || null }, newValue: { label }, performedById: actor.id };
    await lifecycle.record(tx, entry);
    entries.push(entry);
  });
  await lifecycle.flushAudit(organizationId, entries);
  return { id: memberId, label: clean(body?.label, 40) };
};

module.exports = { list, create, update, remove, updateMemberLabel, COLORS };
