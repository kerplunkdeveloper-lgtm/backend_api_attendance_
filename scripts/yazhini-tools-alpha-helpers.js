"use strict";

const toolSuccessStatuses = Object.freeze({ hr_ticket: 201, hr_escalation: 201 });

function expectedToolStatus(toolName) {
  return toolSuccessStatuses[toolName] || 200;
}

function formatHttpStatusMismatch(toolName, phase, expected, actual) {
  const safeTool = /^[a-z][a-z0-9_]{0,48}$/.test(String(toolName)) ? toolName : "unknown_tool";
  const safePhase = phase === "unverified" || phase === "verified" ? phase : "unknown_phase";
  const safeActual = Number.isInteger(actual) && actual >= 100 && actual <= 599 ? actual : "invalid";
  return `HTTP_STATUS_MISMATCH;tool=${safeTool};phase=${safePhase};expected=${expected};actual=${safeActual}`;
}

function buildCleanupPlan(created, auditWhere) {
  const plan = [];
  const organization = created?.organization;
  if (!organization) return plan;

  const organizationId = organization.id;
  if (created.calls?.length) {
    plan.push({
      model: "yazhiniCall",
      where: { organizationId, id: { in: created.calls.map((call) => call.id) } },
      label: "synthetic calls",
    });
  }
  if (auditWhere) plan.push({ model: "auditLog", where: auditWhere, label: "synthetic login audit" });
  if (created.user) {
    plan.push({
      model: "supportTicket",
      where: { organizationId, requesterId: created.user.id, sourcePage: "Yazhini HR voice assistant" },
      label: "synthetic support tickets",
    });
  }
  if (created.employee) {
    plan.push({
      model: "leaveBalance",
      where: { organizationId, employeeId: created.employee.id },
      label: "synthetic leave balances",
    });
    plan.push({ model: "leaveType", where: { organizationId }, label: "synthetic leave types" });
    plan.push({
      model: "employee",
      where: { id: created.employee.id, organizationId, employeeCode: created.employee.employeeCode },
      label: "synthetic employee",
    });
  }
  if (created.user) {
    plan.push({
      model: "user",
      where: { id: created.user.id, organizationId, email: created.user.email },
      label: "synthetic user",
    });
  }
  plan.push({ model: "organization", where: { id: organizationId, name: organization.name }, label: "synthetic organization" });
  return plan;
}

module.exports = { expectedToolStatus, formatHttpStatusMismatch, buildCleanupPlan };
