// Keeps the company chart in step with the employee lifecycle (exit, rehire, reporting manager changes) without ever
// deleting history: assignments are ended, boxes stay in place (and show as open positions), and every change is
// written to OrgChartHistory and the audit log. All functions take a Prisma client or transaction as `db`, and every
// query is scoped by organizationId so one company can never touch another's chart.
const prisma = require("../config/database");
const auditService = require("./audit.service");

const LIVE_STATUSES = ["ACTIVE", "PROBATION", "NOTICE_PERIOD"];
const GONE_STATUSES = ["TERMINATED", "INACTIVE"];
const MAX_DEPTH = 200;

const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const nameOf = (e) => (e ? [e.firstName, e.lastName].filter(Boolean).join(" ") || e.employeeCode || "Employee" : null);

const record = (db, row) =>
  db.orgChartHistory.create({
    data: {
      organizationId: row.organizationId,
      nodeId: row.nodeId || null,
      employeeId: row.employeeId || null,
      action: row.action,
      source: row.source || "MANUAL",
      previousValue: row.previousValue === undefined ? undefined : row.previousValue,
      newValue: row.newValue === undefined ? undefined : row.newValue,
      reason: row.reason || null,
      performedById: row.performedById || null,
    },
  });

// Audit rows are written after the transaction commits (the audit service uses its own connection and never throws).
const flushAudit = async (organizationId, entries) => {
  for (const entry of entries) {
    await auditService.logAction({
      organizationId,
      userId: entry.performedById || null,
      action: entry.action,
      entity: "ORG_CHART",
      entityId: entry.nodeId || entry.employeeId || null,
      employeeId: entry.employeeId || null,
      eventType: `ORG_CHART_${entry.action}`,
      details: {
        source: entry.source || "MANUAL",
        reason: entry.reason || null,
        previous: entry.previousValue ?? null,
        updated: entry.newValue ?? null,
        at: new Date().toISOString(),
      },
    });
  }
};

// Walks up the reporting line from `startId`. Returns true when `targetId` is on that line (or is the start).
const reportsUpTo = async (db, organizationId, startId, targetId) => {
  let cursor = startId;
  const seen = new Set();
  for (let i = 0; cursor && i < MAX_DEPTH; i += 1) {
    if (cursor === targetId) return true;
    if (seen.has(cursor)) return true; // an existing loop: treat as unsafe
    seen.add(cursor);
    const row = await db.employee.findFirst({ where: { id: cursor, organizationId }, select: { reportingManagerId: true } });
    cursor = row?.reportingManagerId || null;
  }
  return false;
};

// Used when a reporting manager is set: the manager must be in the same company and must not already report to the
// employee (directly or through others).
const assertValidReportingManager = async (db, organizationId, employeeId, managerId) => {
  if (!managerId) return;
  if (managerId === employeeId) throw fail("An employee cannot report to themselves.");
  const manager = await db.employee.findFirst({ where: { id: managerId, organizationId, deletedAt: null }, select: { id: true } });
  if (!manager) throw fail("The selected reporting manager was not found in this company.");
  if (await reportsUpTo(db, organizationId, managerId, employeeId)) {
    throw fail("That would create a circular reporting line: the selected manager already reports to this employee.");
  }
};

// Ends every live assignment of an employee. Boxes are kept, so they become open positions.
const endAssignments = async (db, { organizationId, employeeId, reason, source = "AUTO", performedById = null }) => {
  const members = await db.orgChartMember.findMany({
    where: { employeeId, endedAt: null, node: { organizationId } },
    select: { id: true, nodeId: true, node: { select: { title: true, actingEmployeeId: true } } },
  });
  const entries = [];
  const now = new Date();
  for (const member of members) {
    await db.orgChartMember.update({ where: { id: member.id }, data: { endedAt: now, endReason: reason } });
    const entry = { organizationId, nodeId: member.nodeId, employeeId, action: "ASSIGNMENT_ENDED", source, previousValue: { role: member.node.title, active: true }, newValue: { role: member.node.title, active: false, endReason: reason }, reason, performedById };
    await record(db, entry);
    entries.push(entry);
  }
  const acting = await db.orgChartNode.findMany({ where: { organizationId, actingEmployeeId: employeeId }, select: { id: true, title: true } });
  for (const node of acting) {
    await db.orgChartNode.update({ where: { id: node.id }, data: { actingEmployeeId: null } });
    const entry = { organizationId, nodeId: node.id, employeeId, action: "ACTING_CLEARED", source, previousValue: { actingEmployeeId: employeeId }, newValue: { actingEmployeeId: null }, reason, performedById };
    await record(db, entry);
    entries.push(entry);
  }
  return entries;
};

// Employee exit completed (settled / terminated).
const onExitCompleted = async ({ organizationId, employeeId, exitId = null, performedById = null }) => {
  const entries = await prisma.$transaction((tx) => endAssignments(tx, { organizationId, employeeId, reason: exitId ? `EXIT_COMPLETED:${exitId}` : "EXIT_COMPLETED", source: "AUTO", performedById }));
  await flushAudit(organizationId, entries);
  return entries.length;
};

// Safety net: anyone whose record says they have left (deleted, terminated, inactive) must not hold a live seat, no
// matter which screen made the change. Runs before the chart is read.
const reconcile = async (organizationId) => {
  const stale = await prisma.orgChartMember.findMany({
    where: {
      endedAt: null,
      node: { organizationId },
      employee: { is: { OR: [{ deletedAt: { not: null } }, { status: { in: GONE_STATUSES } }] } },
    },
    select: { employeeId: true },
    distinct: ["employeeId"],
  });
  let ended = 0;
  for (const { employeeId } of stale) {
    const entries = await prisma.$transaction((tx) => endAssignments(tx, { organizationId, employeeId, reason: "EMPLOYEE_LEFT", source: "AUTO" }));
    await flushAudit(organizationId, entries);
    ended += entries.length;
  }
  const actingGone = await prisma.orgChartNode.findMany({
    where: { organizationId, actingEmployeeId: { not: null } },
    select: { id: true, actingEmployeeId: true },
  });
  for (const node of actingGone) {
    const emp = await prisma.employee.findFirst({ where: { id: node.actingEmployeeId, organizationId }, select: { deletedAt: true, status: true } });
    if (!emp || emp.deletedAt || GONE_STATUSES.includes(emp.status)) {
      const entries = await prisma.$transaction((tx) => endAssignments(tx, { organizationId, employeeId: node.actingEmployeeId, reason: "EMPLOYEE_LEFT", source: "AUTO" }));
      await flushAudit(organizationId, entries);
    }
  }
  return ended;
};

// Rehire through onboarding: the returning person takes back the seats the previous record held, once each.
const onRehire = async ({ organizationId, newEmployeeId, hrNotes, performedById = null }) => {
  const match = /\[rehire:([0-9a-f-]+)\]/i.exec(String(hrNotes || ""));
  if (!match) return 0;
  const exit = await prisma.employeeExit.findFirst({ where: { id: match[1], organizationId }, select: { employeeId: true } });
  if (!exit) return 0;
  const entries = await prisma.$transaction(async (tx) => {
    const out = [];
    const previous = await tx.orgChartMember.findMany({
      where: { employeeId: exit.employeeId, endedAt: { not: null }, endReason: { startsWith: "EXIT_COMPLETED" }, node: { organizationId } },
      orderBy: { endedAt: "desc" },
      select: { nodeId: true, label: true, node: { select: { title: true } } },
    });
    const done = new Set();
    for (const row of previous) {
      if (done.has(row.nodeId)) continue;
      done.add(row.nodeId);
      const already = await tx.orgChartMember.findFirst({ where: { nodeId: row.nodeId, employeeId: newEmployeeId, endedAt: null }, select: { id: true } });
      if (already) continue;
      const last = await tx.orgChartMember.aggregate({ where: { nodeId: row.nodeId, endedAt: null }, _max: { sortOrder: true } });
      await tx.orgChartMember.create({ data: { nodeId: row.nodeId, employeeId: newEmployeeId, label: row.label || null, sortOrder: (last._max.sortOrder ?? -1) + 1, source: "REHIRE" } });
      const entry = { organizationId, nodeId: row.nodeId, employeeId: newEmployeeId, action: "ASSIGNMENT_RESTORED", source: "AUTO", previousValue: { role: row.node.title, active: false }, newValue: { role: row.node.title, active: true, rehireOfEmployeeId: exit.employeeId }, reason: "REHIRE", performedById };
      await record(tx, entry);
      out.push(entry);
    }
    return out;
  });
  await flushAudit(organizationId, entries);
  return entries.length;
};

// A reporting manager changed: move the person's box under the manager's box when that is unambiguous.
const syncReportingManager = async (db, { organizationId, employeeId, previousManagerId, newManagerId, performedById = null }) => {
  const entries = [];
  if (!newManagerId || previousManagerId === newManagerId) return entries;
  const seats = await db.orgChartMember.findMany({ where: { employeeId, endedAt: null, node: { organizationId } }, select: { nodeId: true, node: { select: { id: true, title: true, parentId: true } } } });
  if (!seats.length) return entries;
  const managerSeat = await db.orgChartMember.findFirst({ where: { employeeId: newManagerId, endedAt: null, node: { organizationId } }, select: { nodeId: true }, orderBy: { sortOrder: "asc" } });
  for (const seat of seats) {
    const base = { organizationId, nodeId: seat.nodeId, employeeId, source: "AUTO", performedById, reason: "REPORTING_MANAGER_CHANGED" };
    const sharing = await db.orgChartMember.count({ where: { nodeId: seat.nodeId, endedAt: null, NOT: { employeeId } } });
    let skipped = null;
    if (!managerSeat) skipped = "The new manager has no seat on the chart";
    else if (sharing > 0) skipped = "The role is shared with other people, so it was not moved";
    else if (managerSeat.nodeId === seat.nodeId) skipped = "The manager sits in the same box";
    else if (seat.node.parentId === managerSeat.nodeId) continue;
    else {
      // Moving under the manager's box must not place the box beneath itself.
      let cursor = managerSeat.nodeId;
      for (let i = 0; cursor && i < MAX_DEPTH; i += 1) {
        if (cursor === seat.nodeId) { skipped = "Moving the box would create a loop in the chart"; break; }
        const parent = await db.orgChartNode.findFirst({ where: { id: cursor, organizationId }, select: { parentId: true } });
        cursor = parent?.parentId || null;
      }
    }
    if (skipped) {
      const entry = { ...base, action: "REPORTING_SYNC_SKIPPED", previousValue: { parentId: seat.node.parentId }, newValue: { requestedManagerId: newManagerId }, reason: skipped };
      await record(db, entry);
      entries.push(entry);
      continue;
    }
    await db.orgChartNode.update({ where: { id: seat.nodeId }, data: { parentId: managerSeat.nodeId } });
    const entry = { ...base, action: "REPORTING_SYNCED", previousValue: { parentId: seat.node.parentId, managerId: previousManagerId || null }, newValue: { parentId: managerSeat.nodeId, managerId: newManagerId } };
    await record(db, entry);
    entries.push(entry);
  }
  return entries;
};

const onReportingManagerChanged = async (params) => {
  const entries = await prisma.$transaction((tx) => syncReportingManager(tx, params));
  await flushAudit(params.organizationId, entries);
  return entries.length;
};

// HR: a manager is leaving (or has left). Either record an acting manager on their box(es) or move their direct
// reports to someone else for good.
const transferResponsibilities = async (organizationId, actor, { fromEmployeeId, toEmployeeId, mode, reason }) => {
  if (!fromEmployeeId || !toEmployeeId) throw fail("Choose the outgoing manager and the person taking over.");
  if (fromEmployeeId === toEmployeeId) throw fail("The new person must be different from the outgoing manager.");
  if (!["ACTING", "PERMANENT"].includes(mode)) throw fail("Mode must be ACTING or PERMANENT.");
  const note = String(reason || "").trim().slice(0, 300) || null;

  const result = await prisma.$transaction(async (tx) => {
    const [from, to] = await Promise.all([
      tx.employee.findFirst({ where: { id: fromEmployeeId, organizationId }, select: { id: true, firstName: true, lastName: true, employeeCode: true, reportingManagerId: true } }),
      tx.employee.findFirst({ where: { id: toEmployeeId, organizationId, deletedAt: null, status: { in: LIVE_STATUSES } }, select: { id: true, firstName: true, lastName: true, employeeCode: true } }),
    ]);
    if (!from) throw fail("Outgoing manager not found in this company.", 404);
    if (!to) throw fail("The person taking over must be an active employee of this company.", 404);

    // Boxes the outgoing manager holds, or last held (ended seats stay linked to their box).
    const seats = await tx.orgChartMember.findMany({ where: { employeeId: from.id, node: { organizationId } }, orderBy: [{ endedAt: "asc" }], select: { nodeId: true, node: { select: { title: true, actingEmployeeId: true } } } });
    const nodes = [...new Map(seats.map((s) => [s.nodeId, s.node])).entries()];
    const entries = [];

    if (mode === "ACTING") {
      if (!nodes.length) throw fail("The outgoing manager has no box on the chart to cover.");
      for (const [nodeId, node] of nodes) {
        await tx.orgChartNode.update({ where: { id: nodeId }, data: { actingEmployeeId: to.id } });
        const entry = { organizationId, nodeId, employeeId: to.id, action: "ACTING_SET", source: "MANUAL", previousValue: { actingEmployeeId: node.actingEmployeeId || null }, newValue: { actingEmployeeId: to.id, actingFor: from.id }, reason: note, performedById: actor.id };
        await record(tx, entry);
        entries.push(entry);
      }
      return { entries, moved: 0, mode };
    }

    const reports = await tx.employee.findMany({ where: { organizationId, reportingManagerId: from.id, deletedAt: null, status: { notIn: GONE_STATUSES } }, select: { id: true, firstName: true, lastName: true, employeeCode: true } });
    const moving = reports.filter((r) => r.id !== to.id);
    for (const report of moving) {
      if (await reportsUpTo(tx, organizationId, to.id, report.id)) {
        throw fail(`Cannot move ${nameOf(report)} under ${nameOf(to)}: that would create a circular reporting line.`, 409);
      }
    }
    const ids = moving.map((r) => r.id);
    if (ids.length) await tx.employee.updateMany({ where: { id: { in: ids }, organizationId }, data: { reportingManagerId: to.id } });
    // The new person must not end up reporting to themselves; they inherit the outgoing manager's own manager.
    if (reports.some((r) => r.id === to.id)) await tx.employee.update({ where: { id: to.id }, data: { reportingManagerId: from.reportingManagerId || null } });
    for (const report of moving) {
      const entry = { organizationId, employeeId: report.id, action: "REPORTING_TRANSFERRED", source: "MANUAL", previousValue: { managerId: from.id, manager: nameOf(from) }, newValue: { managerId: to.id, manager: nameOf(to) }, reason: note, performedById: actor.id };
      await record(tx, entry);
      entries.push(entry);
      entries.push(...(await syncReportingManager(tx, { organizationId, employeeId: report.id, previousManagerId: from.id, newManagerId: to.id, performedById: actor.id })));
    }
    for (const [nodeId, node] of nodes) {
      if (node.actingEmployeeId) {
        await tx.orgChartNode.update({ where: { id: nodeId }, data: { actingEmployeeId: null } });
        const entry = { organizationId, nodeId, employeeId: to.id, action: "ACTING_CLEARED", source: "MANUAL", previousValue: { actingEmployeeId: node.actingEmployeeId }, newValue: { actingEmployeeId: null }, reason: "Reporting lines transferred permanently", performedById: actor.id };
        await record(tx, entry);
        entries.push(entry);
      }
    }
    return { entries, moved: moving.length, mode };
  });

  await flushAudit(organizationId, result.entries);
  return { mode: result.mode, moved: result.moved };
};

const listHistory = async (organizationId, { nodeId, employeeId, limit = 100 } = {}) => {
  const rows = await prisma.orgChartHistory.findMany({
    where: { organizationId, ...(nodeId ? { nodeId } : {}), ...(employeeId ? { employeeId } : {}) },
    orderBy: { createdAt: "desc" },
    take: Math.min(Math.max(Number(limit) || 100, 1), 300),
  });
  const employeeIds = [...new Set(rows.flatMap((r) => [r.employeeId]).filter(Boolean))];
  const userIds = [...new Set(rows.map((r) => r.performedById).filter(Boolean))];
  const nodeIds = [...new Set(rows.map((r) => r.nodeId).filter(Boolean))];
  const [employees, users, nodes] = await Promise.all([
    employeeIds.length ? prisma.employee.findMany({ where: { id: { in: employeeIds }, organizationId }, select: { id: true, firstName: true, lastName: true, employeeCode: true } }) : [],
    userIds.length ? prisma.user.findMany({ where: { id: { in: userIds }, organizationId }, select: { id: true, email: true, employee: { select: { firstName: true, lastName: true } } } }) : [],
    nodeIds.length ? prisma.orgChartNode.findMany({ where: { id: { in: nodeIds }, organizationId }, select: { id: true, title: true } }) : [],
  ]);
  const empMap = new Map(employees.map((e) => [e.id, nameOf(e)]));
  const userMap = new Map(users.map((u) => [u.id, nameOf(u.employee) || u.email]));
  const nodeMap = new Map(nodes.map((n) => [n.id, n.title]));
  return rows.map((r) => ({
    id: r.id,
    action: r.action,
    source: r.source,
    reason: r.reason,
    previousValue: r.previousValue,
    newValue: r.newValue,
    createdAt: r.createdAt,
    role: r.nodeId ? nodeMap.get(r.nodeId) || "Removed role" : null,
    employee: r.employeeId ? empMap.get(r.employeeId) || null : null,
    employeeId: r.employeeId,
    performedBy: r.performedById ? userMap.get(r.performedById) || "User" : "System",
  }));
};

module.exports = {
  LIVE_STATUSES,
  GONE_STATUSES,
  record,
  flushAudit,
  reportsUpTo,
  assertValidReportingManager,
  endAssignments,
  onExitCompleted,
  reconcile,
  onRehire,
  syncReportingManager,
  onReportingManagerChanged,
  transferResponsibilities,
  listHistory,
};
