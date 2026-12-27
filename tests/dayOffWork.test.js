const { describe, it, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma, stubSideEffects } = require("./helpers/mockPrisma");

stubSideEffects();

const employee = { id: "emp-1", userId: "u-emp", organizationId: "org-1", branchId: null, shiftId: "s-1", firstName: "Asha", lastName: "R", user: { role: "EMPLOYEE" } };
const sunday = new Date("2026-10-25T00:00:00.000Z");

let requests;
let notifications;
let holidayToday;
let weeklyOff;
let requesterRole;
let reviewers;
let attendanceRows;

const shift = () => ({ id: "s-1", name: "General", startTime: "09:00", endTime: "18:00", graceMinutes: 10, workingDays: weeklyOff ? "1,2,3,4,5" : "0,1,2,3,4,5,6" });

mockPrisma({
  organization: { findUnique: async () => ({ timezone: "UTC", name: "Acme" }) },
  employee: { findFirst: async () => ({ ...employee, user: { role: requesterRole }, shift: shift() }) },
  shiftOverride: { findUnique: async () => null },
  shift: { findFirst: async () => shift(), findUnique: async () => shift() },
  holiday: { findFirst: async () => holidayToday },
  companyLeave: { findFirst: async () => null },
  attendance: {
    findUnique: async ({ where }) => attendanceRows.find((row) => row.employeeId === where.employeeId_date.employeeId && row.date.toISOString() === where.employeeId_date.date.toISOString()) || null,
    findMany: async () => attendanceRows,
  },
  user: { findMany: async ({ where }) => reviewers.filter((u) => where.role.in.includes(u.role) && u.id !== where.id.not) },
  notification: {
    createMany: async ({ data }) => {
      notifications.push(...data);
      return { count: data.length };
    },
  },
  dayOffWorkRequest: {
    findFirst: async ({ where, include }) => {
      const row = requests.find((r) => (!where.id || r.id === where.id) && (!where.employeeId || r.employeeId === where.employeeId) && (!where.organizationId || r.organizationId === where.organizationId));
      if (!row) return null;
      // The real query returns the requester with the row when asked to.
      return include?.employee ? { ...row, employee: { id: employee.id, userId: employee.userId, firstName: employee.firstName, user: { role: requesterRole } } } : row;
    },
    create: async ({ data }) => {
      const row = { id: `req-${requests.length + 1}`, createdAt: new Date(), ...data };
      requests.push(row);
      return row;
    },
    update: async ({ where, data }) => {
      const row = requests.find((r) => r.id === where.id);
      Object.assign(row, data);
      return row;
    },
    updateMany: async ({ where, data }) => {
      const rows = requests.filter((r) => r.id === where.id && (!where.status || r.status === where.status));
      rows.forEach((row) => Object.assign(row, data));
      return { count: rows.length };
    },
    findMany: async () => requests,
    count: async () => requests.length,
    groupBy: async () => [{ status: "PENDING", _count: { _all: requests.filter((r) => r.status === "PENDING").length } }],
  },
});

const service = require("../src/services/dayoff-work.service");

describe("working on a day off", () => {
  beforeEach(() => {
    // A Sunday: the weekly off.
    mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-25T08:00:00.000Z") });
    requests = [];
    notifications = [];
    holidayToday = null;
    weeklyOff = true;
    requesterRole = "EMPLOYEE";
    attendanceRows = [];
    reviewers = [
      { id: "u-admin", role: "COMPANY_ADMIN" },
      { id: "u-hr", role: "MANAGER" },
    ];
  });
  afterEach(() => mock.timers.reset());

  it("refuses a request on an ordinary working day", async () => {
    weeklyOff = false;
    await assert.rejects(() => service.createRequest("u-emp", "org-1", { reasonType: "SHOOT" }), (e) => e.statusCode === 400 && /normal working day/.test(e.message));
  });

  it("needs a known reason, and a description for 'other'", async () => {
    await assert.rejects(() => service.createRequest("u-emp", "org-1", { reasonType: "PARTY" }), (e) => e.statusCode === 400);
    await assert.rejects(() => service.createRequest("u-emp", "org-1", { reasonType: "OTHER", note: " " }), /what the work is/);
  });

  it("records a pending request for the day, telling HR and the admin (not the employee)", async () => {
    const request = await service.createRequest("u-emp", "org-1", { reasonType: "SHOOT", note: "Product shoot at the studio" });
    assert.equal(request.status, "PENDING");
    assert.equal(request.dayKind, "WEEK_OFF");
    assert.equal(request.reasonType, "SHOOT");
    assert.equal(request.date.toISOString(), sunday.toISOString());
    assert.deepEqual(notifications.map((n) => n.userId).sort(), ["u-admin", "u-hr"]);
    assert.match(notifications[0].message, /Asha R wants to work on .*Sunday.*weekly off.*Shoot/);
  });

  it("lets a weekly-off employee request next-day hours review before punching", async () => {
    const request = await service.createRequest("u-emp", "org-1", { reasonType: "CLIENT_VISIT", note: "Customer site", approvalAfterWork: true });
    assert.equal(request.status, "PENDING");
    assert.equal(request.approvalAfterWork, true);
    assert.equal(request.dayKind, "WEEK_OFF");
    assert.match(notifications[0].message, /submit completed hours for review tomorrow/);
  });

  it("only allows post-work review the next day after both punches are complete", async () => {
    await service.createRequest("u-emp", "org-1", { reasonType: "TRAVEL", approvalAfterWork: true });
    await assert.rejects(
      () => service.reviewRequest("req-1", "org-1", "u-hr", { status: "APPROVED" }, "MANAGER"),
      (error) => error.code === "DAY_OFF_HOURS_NOT_READY",
    );

    mock.timers.setTime(new Date("2026-10-26T08:00:00.000Z").getTime());
    await assert.rejects(
      () => service.reviewRequest("req-1", "org-1", "u-hr", { status: "APPROVED" }, "MANAGER"),
      (error) => error.code === "DAY_OFF_HOURS_NOT_READY" && /punch in and out/.test(error.message),
    );

    attendanceRows = [{ employeeId: "emp-1", date: sunday, checkIn: new Date("2026-10-25T09:00:00Z"), checkOut: new Date("2026-10-25T15:00:00Z"), workingMinutes: 330 }];
    const { records } = await service.getRequests("org-1", { status: "PENDING" }, "MANAGER");
    assert.equal(records[0].approvalReady, true);
    assert.equal(records[0].actualWorkedMinutes, 330);

    const approved = await service.reviewRequest("req-1", "org-1", "u-hr", { status: "APPROVED" }, "MANAGER");
    assert.equal(approved.status, "APPROVED");
    assert.match(notifications.at(-1).message, /weekly-off work hours.*approved/);
  });

  it("does not allow post-work approval for a holiday or future date", async () => {
    weeklyOff = false;
    holidayToday = { name: "Diwali" };
    await assert.rejects(
      () => service.createRequest("u-emp", "org-1", { reasonType: "TRAVEL", approvalAfterWork: true }),
      /only when punching in on today's weekly off/,
    );
    weeklyOff = true;
    holidayToday = null;
    await assert.rejects(
      () => service.createRequest("u-emp", "org-1", { reasonType: "TRAVEL", date: "2026-11-01", approvalAfterWork: true }),
      /only when punching in on today's weekly off/,
    );
  });

  it("names a holiday as the reason the day is closed", async () => {
    weeklyOff = false;
    holidayToday = { name: "Diwali" };
    const request = await service.createRequest("u-emp", "org-1", { reasonType: "TRAVEL" });
    assert.equal(request.dayKind, "HOLIDAY");
  });

  it("does not take a second request while one is waiting or approved", async () => {
    await service.createRequest("u-emp", "org-1", { reasonType: "SHOOT" });
    await assert.rejects(() => service.createRequest("u-emp", "org-1", { reasonType: "SHOOT" }), (e) => e.statusCode === 409 && /waiting/.test(e.message));
    requests[0].status = "APPROVED";
    await assert.rejects(() => service.createRequest("u-emp", "org-1", { reasonType: "SHOOT" }), (e) => e.statusCode === 409 && /already approved/.test(e.message));
  });

  it("lets someone ask again after a rejection, reopening the same request", async () => {
    await service.createRequest("u-emp", "org-1", { reasonType: "SHOOT" });
    requests[0].status = "REJECTED";
    requests[0].reviewNote = "Not needed";
    const again = await service.createRequest("u-emp", "org-1", { reasonType: "CLIENT_VISIT", note: "Client moved the date" });
    assert.equal(requests.length, 1);
    assert.equal(again.status, "PENDING");
    assert.equal(again.reviewNote, null);
    assert.equal(again.reasonType, "CLIENT_VISIT");
  });

  it("HR or an admin can approve an employee's request, and the employee is told", async () => {
    await service.createRequest("u-emp", "org-1", { reasonType: "SHOOT" });
    notifications.length = 0;
    for (const role of ["MANAGER", "COMPANY_ADMIN"]) {
      requests[0].status = "PENDING";
      const done = await service.reviewRequest("req-1", "org-1", "u-reviewer", { status: "APPROVED" }, role);
      assert.equal(done.status, "APPROVED");
    }
    assert.equal(notifications.at(-1).userId, "u-emp");
    assert.match(notifications.at(-1).message, /You can punch in/);
  });

  it("an employee's rejection note reaches them", async () => {
    await service.createRequest("u-emp", "org-1", { reasonType: "SHOOT" });
    notifications.length = 0;
    await service.reviewRequest("req-1", "org-1", "u-hr", { status: "REJECTED", reviewNote: "Shoot moved to Monday" }, "MANAGER");
    assert.match(notifications[0].message, /not approved.*Shoot moved to Monday/);
  });

  it("HR cannot approve a request raised by HR or an admin: only an admin can", async () => {
    requesterRole = "MANAGER";
    await service.createRequest("u-emp", "org-1", { reasonType: "TRAVEL" });
    await assert.rejects(() => service.reviewRequest("req-1", "org-1", "u-other-hr", { status: "APPROVED" }, "MANAGER"), (e) => e.statusCode === 403);
    const done = await service.reviewRequest("req-1", "org-1", "u-admin", { status: "APPROVED" }, "COMPANY_ADMIN");
    assert.equal(done.status, "APPROVED");
  });

  it("nobody approves their own request", async () => {
    await service.createRequest("u-emp", "org-1", { reasonType: "SHOOT" });
    await assert.rejects(() => service.reviewRequest("req-1", "org-1", "u-emp", { status: "APPROVED" }, "COMPANY_ADMIN"), (e) => e.statusCode === 403 && /own request/.test(e.message));
  });

  it("a request can be decided once", async () => {
    await service.createRequest("u-emp", "org-1", { reasonType: "SHOOT" });
    await service.reviewRequest("req-1", "org-1", "u-hr", { status: "APPROVED" }, "MANAGER");
    await assert.rejects(() => service.reviewRequest("req-1", "org-1", "u-admin", { status: "REJECTED" }, "COMPANY_ADMIN"), (e) => e.statusCode === 409);

    // Two reviewers deciding at the same moment: one wins, the other is told.
    requests[0].status = "PENDING";
    const results = await Promise.allSettled([
      service.reviewRequest("req-1", "org-1", "u-hr", { status: "APPROVED" }, "MANAGER"),
      service.reviewRequest("req-1", "org-1", "u-admin", { status: "REJECTED" }, "COMPANY_ADMIN"),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
    assert.equal(results.find((r) => r.status === "rejected").reason.statusCode, 409);
    assert.equal(requests[0].status, results[0].status === "fulfilled" ? "APPROVED" : "REJECTED");
  });

  it("only APPROVED or REJECTED are decisions", async () => {
    await assert.rejects(() => service.reviewRequest("req-1", "org-1", "u-hr", { status: "MAYBE" }, "MANAGER"), (e) => e.statusCode === 400);
  });

  it("does not approve a request after its workday has ended", async () => {
    await service.createRequest("u-emp", "org-1", { reasonType: "SHOOT" });
    mock.timers.setTime(new Date("2026-10-26T08:00:00.000Z").getTime());
    await assert.rejects(
      () => service.reviewRequest("req-1", "org-1", "u-hr", { status: "APPROVED" }, "MANAGER"),
      (e) => e.statusCode === 409 && e.code === "DAY_OFF_APPROVAL_WINDOW_CLOSED" && /workday has ended/.test(e.message),
    );
    assert.equal(requests[0].status, "PENDING");
  });
});
