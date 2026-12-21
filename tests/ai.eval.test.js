/**
 * AI Assistant evaluation set. It runs without a model: it pins which
 * questions get a verified, model-free answer (and which one), which go to the
 * model, and which tools each role is given. Add a row here whenever a real
 * question is answered wrongly, so the fix stays fixed.
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma } = require("./helpers/mockPrisma");

mockPrisma({});
const { routeQuestion, toolsFor, sanitizePageContext, isClearlyOutOfScope } = require("../src/services/ai.service");

const MODEL = null;
// [question, role, expected route or MODEL]
const ROUTING_CASES = [
  // Daily briefing
  ["Give me today's exception briefing", "MANAGER", "dailyBriefing"],
  ["What needs my attention?", "HR", "dailyBriefing"],
  // Today's absences, lateness and leave
  ["Who is absent today?", "HR", "todayAbsent"],
  ["Show today's absent list", "MANAGER", "todayAbsent"],
  ["How many employees are absent today", "COMPANY_ADMIN", "todayAbsent"],
  ["Who came late today?", "MANAGER", "todayLate"],
  ["List late employees today", "HR", "todayLate"],
  ["Who is on leave today?", "HR", "todayLeave"],
  ["How many people are on leave today", "MANAGER", "todayLeave"],
  // Exact punch times
  ["Show my punch in time today", "EMPLOYEE", "exactPunch"],
  ["What was my check-out time yesterday?", "EMPLOYEE", "exactPunch"],
  ["punch in and punch out on 2026-12-01", "EMPLOYEE", "exactPunch"],
  // Today's attendance summary
  ["What is my attendance status?", "EMPLOYEE", "todayAttendance"],
  ["Show today's attendance summary", "HR", "todayAttendance"],
  ["How many are present today?", "MANAGER", "todayAttendance"],
  // Employee directory
  ["Show employee names and codes", "HR", "employeeDirectory"],
  ["List all employees", "MANAGER", "employeeDirectory"],

  // Regressions: these used to get a wrong fixed answer and must reach the model.
  ["Show my team's leave this month", "MANAGER", MODEL],
  ["Tell me employee Ravi's attendance in November", "HR", MODEL],
  ["Show my late days this month", "EMPLOYEE", MODEL],
  ["How many people are WFH today?", "HR", MODEL],
  ["Attendance summary for November", "HR", MODEL],
  ["Who was absent yesterday?", "HR", MODEL],
  ["Who was late last week?", "MANAGER", MODEL],
  ["Why is my punch-in not working today?", "EMPLOYEE", MODEL],
  ["How do I correct my punch out from yesterday?", "EMPLOYEE", MODEL],
  ["Who punched in late today?", "MANAGER", "todayLate"],
  // Answered straight from the employee's own leave balance (route added with the AI assistant overhaul).
  ["How many leaves are remaining?", "EMPLOYEE", "myLeaveBalance"],
  ["How many leaves does my team have left?", "MANAGER", MODEL],
  ["Is my leave today approved?", "EMPLOYEE", MODEL],
  ["Who is on leave today?", "EMPLOYEE", MODEL],
  ["Show all employees with code, branch, and status", "HR", MODEL],
  ["List employees in the Sales department", "HR", MODEL],
  ["Show yesterday's attendance", "EMPLOYEE", MODEL],
  ["Compare attendance this month vs last month", "HR", MODEL],
  ["Explain this report", "HR", MODEL],
  ["Run a payroll pre-check for this month", "HR", MODEL],
  ["Apply casual leave from 2026-12-01 to 2026-12-02 for personal work", "EMPLOYEE", MODEL],
  ["I forgot to punch out yesterday, fix it to 18:30", "EMPLOYEE", MODEL],
  // Tamil / Tanglish always go to the model, which answers in the same language.
  ["இன்று யார் விடுப்பில் இருக்கிறார்கள்?", "HR", MODEL],
  ["Inniku yaaru leave la irukanga?", "HR", MODEL],
];

const toolNames = (role, extra = {}) => toolsFor({ role, organizationId: "org-1", employee: { id: "emp-1", departmentId: "dept-1" }, ...extra }).map((tool) => tool.name);

describe("AI eval: question routing", () => {
  for (const [question, role, expected] of ROUTING_CASES) {
    it(`${role}: "${question}" → ${expected || "model"}`, () => {
      assert.equal(routeQuestion(question, role), expected);
    });
  }
});

describe("AI eval: tools by role", () => {
  it("gives employees self-service tools but no team, salary or approval tools", () => {
    const names = toolNames("EMPLOYEE");
    for (const name of ["applyLeaveRequest", "applyWorkFromHomeRequest", "applyAttendanceCorrection", "applyOvertimeRequest", "applyExpenseClaim", "cancelMyLeaveRequest", "getMyLeaveBalance", "getTodayAbsentSummary"]) assert.ok(names.includes(name), name);
    for (const name of ["listAuthorizedEmployees", "getTodayLeaveSummary", "getWorkforceKpiReport", "getPayrollPreCheck", "getEmployeeSalaryStructure", "reviewApproval", "getPendingApprovals"]) assert.ok(!names.includes(name), name);
  });

  it("gives managers team reports and approvals but no salary tools", () => {
    const names = toolNames("MANAGER");
    for (const name of ["getWorkforceKpiReport", "getAttendanceTrend", "getOvertimeByDepartment", "getPendingApprovals", "reviewApproval", "getTodayLeaveSummary"]) assert.ok(names.includes(name), name);
    for (const name of ["getPayrollPreCheck", "getEmployeeSalaryStructure", "getEmployeePayrollBreakdown", "getAuthorizedEmployeePayrollSummary"]) assert.ok(!names.includes(name), name);
  });

  it("gives HR the payroll pre-check and salary tools", () => {
    const names = toolNames("HR");
    for (const name of ["getPayrollPreCheck", "getEmployeeSalaryStructure", "getEmployeePayrollBreakdown", "getWorkforceKpiReport"]) assert.ok(names.includes(name), name);
  });

  it("never lets the model send a confirmation value", () => {
    for (const role of ["EMPLOYEE", "MANAGER", "HR", "COMPANY_ADMIN"]) {
      for (const tool of toolsFor({ role, organizationId: "org-1", employee: { id: "emp-1", departmentId: "dept-1" } })) {
        assert.ok(!("confirmation" in (tool.parameters.properties || {})), `${role}/${tool.name} exposes confirmation`);
      }
    }
  });
});

describe("AI eval: scope and page context", () => {
  it("refuses obvious off-topic questions only", () => {
    assert.equal(isClearlyOutOfScope("Tell me a joke"), true);
    assert.equal(isClearlyOutOfScope("What's the weather in Chennai?"), true);
    assert.equal(isClearlyOutOfScope("Is the holiday on Pongal approved?"), false);
  });

  it("keeps only safe page-context fields", () => {
    const context = sanitizePageContext({ page: "/workforce-kpi", view: "Employee performance KPIs<script>", from: "2026-11-01", to: "not-a-date", employeeId: "abc-123", employeeName: "Ravi <b>K</b>" });
    assert.equal(context.page, "/workforce-kpi");
    assert.equal(context.view, "Employee performance KPIsscript");
    assert.equal(context.from, "2026-11-01");
    assert.equal(context.to, null);
    assert.equal(context.employeeName, "Ravi bKb");
    assert.equal(sanitizePageContext({ page: "javascript:alert(1)" }), null);
  });
});
