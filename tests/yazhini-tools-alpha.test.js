"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { expectedToolStatus, formatHttpStatusMismatch, buildCleanupPlan } = require("../scripts/yazhini-tools-alpha-helpers");

test("Yazhini Alpha tools expect 201 only for ticket and escalation writes", () => {
  const expected = {
    identity_status: 200,
    attendance: 200,
    leave_balance: 200,
    leave_status: 200,
    permission: 200,
    overtime: 200,
    payroll: 200,
    shift_details: 200,
    hr_ticket: 201,
    hr_escalation: 201,
    outcome_capture: 200,
  };
  assert.equal(Object.keys(expected).length, 11);
  for (const [tool, status] of Object.entries(expected)) assert.equal(expectedToolStatus(tool), status, tool);
});

test("HTTP failure diagnostics expose only sanitized tool, phase and status values", () => {
  assert.equal(
    formatHttpStatusMismatch("hr_ticket", "verified", 201, 500),
    "HTTP_STATUS_MISMATCH;tool=hr_ticket;phase=verified;expected=201;actual=500",
  );
  assert.equal(
    formatHttpStatusMismatch("hr_ticket\nprivate-body", "unexpected", 201, "payload"),
    "HTTP_STATUS_MISMATCH;tool=unknown_tool;phase=unknown_phase;expected=201;actual=invalid",
  );
});

test("synthetic cleanup deletes calls, audit, tickets, leave balances and leave types before employee, user and tenant", () => {
  const created = {
    organization: { id: "synthetic-org", name: "SYNTHETIC-YAZHINI" },
    user: { id: "synthetic-user", email: "synthetic@invalid.example" },
    employee: { id: "synthetic-employee", employeeCode: "SYN-YT-123" },
    calls: [{ id: "synthetic-call-a" }, { id: "synthetic-call-b" }],
  };
  const auditWhere = { action: "LOGIN", entity: "AUTH", deviceId: "YAZHINI-TOOLS-marker", organizationId: "synthetic-org", userId: "synthetic-user", entityId: "synthetic-user" };
  const plan = buildCleanupPlan(created, auditWhere);

  assert.deepEqual(plan.map((item) => item.model), [
    "yazhiniCall", "auditLog", "supportTicket", "leaveBalance", "leaveType", "employee", "user", "organization",
  ]);
  assert.deepEqual(plan[0].where, { organizationId: "synthetic-org", id: { in: ["synthetic-call-a", "synthetic-call-b"] } });
  assert.deepEqual(plan[2].where, { organizationId: "synthetic-org", requesterId: "synthetic-user", sourcePage: "Yazhini HR voice assistant" });
  assert.deepEqual(plan[3].where, { organizationId: "synthetic-org", employeeId: "synthetic-employee" });
  assert.deepEqual(plan[4].where, { organizationId: "synthetic-org" });
  assert.deepEqual(plan[5].where, { id: "synthetic-employee", organizationId: "synthetic-org", employeeCode: "SYN-YT-123" });
  assert.deepEqual(plan[6].where, { id: "synthetic-user", organizationId: "synthetic-org", email: "synthetic@invalid.example" });
  assert.deepEqual(plan[7].where, { id: "synthetic-org", name: "SYNTHETIC-YAZHINI" });
});

test("cleanup plan refuses to broaden beyond the exact synthetic organization", () => {
  assert.deepEqual(buildCleanupPlan({ organization: null, user: null, employee: null, calls: [] }, null), []);
});
