const { describe, it, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma } = require("./helpers/mockPrisma");

const install = (path, exports) => { require.cache[path] = { id: path, filename: path, loaded: true, exports }; };

let leaveRequestRow = null;
let employees = [];
let payslipsByMonth = {};
let missingPunchOuts = [];
let pendingCounts = {};
let briefingUsers = [];
let briefingNotified = [];

mockPrisma({
  leaveRequest: { findFirst: async ({ where }) => (leaveRequestRow && leaveRequestRow.id === where.id && where.employeeId === "emp-1" ? leaveRequestRow : null), count: async () => pendingCounts.leave || 0 },
  employee: { findMany: async () => employees },
  payslip: { findMany: async ({ where }) => payslipsByMonth[`${where.year}-${where.month}`] || [] },
  attendance: { groupBy: async () => missingPunchOuts },
  overtimeRequest: { count: async () => pendingCounts.overtime || 0 },
  attendanceCorrection: { count: async () => pendingCounts.correction || 0 },
  expenseClaim: { count: async () => pendingCounts.expense || 0 },
  organization: { findMany: async () => [{ id: "org-1", timezone: "Asia/Kolkata", subscriptionPlan: "ENTERPRISE", aiSettings: null }] },
  user: { findMany: async () => briefingUsers },
  notification: { findMany: async () => briefingNotified.map((userId) => ({ userId })) },
});

const delivered = [];
install(require.resolve("../src/services/notification-delivery.service"), { createMany: async ({ data }) => { delivered.push(...data); briefingNotified.push(...data.map((row) => row.userId)); return { count: data.length }; }, create: async () => ({}) });
install(require.resolve("../src/services/ai.service"), { getDailyExceptionBriefing: async (user) => ({ counts: user.role === "HR" ? { total: 3, missingPunches: 1, lateArrivals: 2 } : { total: 0 } }) });

const requests = require("../src/services/ai-request.service");
const { getPayrollPreCheck } = require("../src/services/ai-insights.service");
const { sendDailyBriefings, BRIEFING_TITLE } = require("../src/services/ai-briefing.service");

const user = (role = "EMPLOYEE") => ({ id: "user-1", role, organizationId: "org-1", organization: { timezone: "Asia/Kolkata", subscriptionPlan: "ENTERPRISE" }, employee: { id: "emp-1", departmentId: "dept-1" } });

describe("AI self-service request previews", () => {
  it("previews Work From Home and never submits without the server's confirmation", async () => {
    const result = await requests.applyWorkFromHome(user(), { startDate: "2026-12-21", reason: "Plumber visit" });
    assert.equal(result.requiresConfirmation, true);
    assert.deepEqual(result.preview, { requestType: "WORK_FROM_HOME", employee: "self", startDate: "2026-12-21", endDate: "2026-12-21", reason: "Plumber visit" });
  });

  it("validates attendance corrections", async () => {
    await assert.rejects(() => requests.applyAttendanceCorrection(user(), { date: "2026-12-16", reason: "Forgot" }), /punch-in time, punch-out time/);
    await assert.rejects(() => requests.applyAttendanceCorrection(user(), { date: "2026-12-16", checkInTime: "18:00", checkOutTime: "09:00", reason: "Wrong" }), /after punch-in/);
    const result = await requests.applyAttendanceCorrection(user(), { date: "2026-12-16", checkOutTime: "18:30", reason: "Forgot to punch out" });
    assert.equal(result.preview.checkOutTime, "18:30");
    assert.equal(result.requiresConfirmation, true);
  });

  it("validates overtime and expense claims", async () => {
    await assert.rejects(() => requests.applyOvertime(user(), { date: "2026-12-16", startTime: "20:00", endTime: "19:00", reason: "Release" }), /after the start/);
    const overtime = await requests.applyOvertime(user(), { date: "2026-12-16", startTime: "19:00", endTime: "21:30", reason: "Release" });
    assert.equal(overtime.preview.minutes, 150);
    await assert.rejects(() => requests.applyExpenseClaim(user(), { category: "LUNCH", amount: 200, date: "2026-12-16", title: "Lunch" }), /category must be one of/);
    await assert.rejects(() => requests.applyExpenseClaim(user(), { category: "TRAVEL", amount: -5, date: "2026-12-16", title: "Cab" }), /positive/);
    const expense = await requests.applyExpenseClaim(user(), { category: "travel", amount: 349.999, date: "2026-12-16", title: "Cab to client" });
    assert.equal(expense.preview.category, "TRAVEL");
    assert.equal(expense.preview.amount, 350);
  });

  it("cancels only the caller's own pending or approved leave", async () => {
    leaveRequestRow = null;
    await assert.rejects(() => requests.cancelMyLeave(user(), { requestId: "someone-elses" }), (error) => error.statusCode === 404);
    leaveRequestRow = { id: "leave-9", status: "REJECTED", startDate: new Date("2026-12-24"), endDate: new Date("2026-12-24"), totalDays: 1, leaveType: { name: "Casual Leave" } };
    await assert.rejects(() => requests.cancelMyLeave(user(), { requestId: "leave-9" }), /already rejected/);
    leaveRequestRow.status = "APPROVED";
    const result = await requests.cancelMyLeave(user(), { requestId: "leave-9" });
    assert.equal(result.requiresConfirmation, true);
    assert.equal(result.preview.startDate, "2026-12-24");
  });
});

describe("AI payroll pre-check", () => {
  beforeEach(() => {
    employees = [
      { id: "e1", employeeCode: "E1", firstName: "Asha", lastName: "R", department: { name: "Ops" }, salaryStructure: { id: "s1" } },
      { id: "e2", employeeCode: "E2", firstName: "Bala", lastName: "K", department: { name: "Ops" }, salaryStructure: null },
      { id: "e3", employeeCode: "E3", firstName: "Chitra", lastName: "M", department: { name: "Sales" }, salaryStructure: { id: "s3" } },
    ];
    payslipsByMonth = {
      "2026-11": [{ employeeId: "e1", status: "DRAFT", netSalary: 30000, grossSalary: 33000, unpaidLeaveDays: 0, deductionsTotal: 3000 }],
      "2026-10": [{ employeeId: "e1", status: "DISBURSED", netSalary: 50000 }],
    };
    missingPunchOuts = [{ employeeId: "e3", _count: { _all: 3 } }];
    pendingCounts = { leave: 2, overtime: 1, correction: 0, expense: 0 };
  });

  it("reports setup gaps, pay jumps, missing payslips and pending approvals without changing anything", async () => {
    const result = await getPayrollPreCheck(user("HR"), { year: 2026, month: 11 });
    const types = result.issues.map((issue) => issue.type);
    assert.ok(types.includes("MISSING_SALARY_STRUCTURE"));
    assert.ok(types.includes("LARGE_NET_CHANGE"));
    assert.ok(types.includes("MISSING_PAYSLIP"), "E3 has a structure but no payslip");
    assert.ok(types.includes("MISSING_PUNCH_OUTS"));
    assert.ok(types.includes("PENDING_APPROVALS"));
    assert.equal(result.issues[0].severity, "HIGH");
    assert.equal(result.pending.leaveRequests, 2);
    assert.match(result.notes, /nothing/i);
  });

  it("is refused for managers and employees", async () => {
    await assert.rejects(() => getPayrollPreCheck(user("MANAGER"), { year: 2026, month: 11 }), (error) => error.statusCode === 403);
    await assert.rejects(() => getPayrollPreCheck(user("EMPLOYEE"), { year: 2026, month: 11 }), (error) => error.statusCode === 403);
  });
});

describe("AI morning briefing", () => {
  beforeEach(() => {
    process.env.AI_ASSISTANT_ENABLED = "true";
    delete process.env.AI_DAILY_BRIEFING_TIME;
    delivered.length = 0;
    briefingNotified = [];
    briefingUsers = [
      { id: "hr-1", role: "HR", organizationId: "org-1", employee: { id: "e9", departmentId: null } },
      { id: "mgr-1", role: "MANAGER", organizationId: "org-1", employee: { id: "e8", departmentId: "dept-1" } },
    ];
  });
  afterEach(() => mock.timers.reset());

  it("waits until 09:30 local time", async () => {
    await sendDailyBriefings(new Date("2026-12-17T03:30:00.000Z")); // 09:00 IST
    assert.equal(delivered.length, 0);
  });

  it("notifies reviewers with exceptions once per day", async () => {
    await sendDailyBriefings(new Date("2026-12-18T04:15:00.000Z")); // 09:45 IST
    assert.equal(delivered.length, 1, "only the HR user has exceptions");
    assert.equal(delivered[0].userId, "hr-1");
    assert.equal(delivered[0].title, BRIEFING_TITLE);
    assert.match(delivered[0].message, /3 item\(s\)/);
    await sendDailyBriefings(new Date("2026-12-18T04:20:00.000Z"));
    assert.equal(delivered.length, 1);
  });
});
