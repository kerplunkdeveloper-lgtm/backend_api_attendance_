const { describe, it, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma, installModule } = require("./helpers/mockPrisma");
const { getLocalDateOnly } = require("../src/utils/datetime");

// Stub only the outbound side effects — NOT notification.service itself,
// which is the module under test (stubSideEffects() would replace it with a
// no-op and silently turn every assertion below into "undefined").
// Records every send so the tests can assert who was messaged, on which channel.
const sent = [];
const recorder = (channel) =>
  new Proxy({}, { get: (_, fn) => async (...args) => { sent.push({ channel, fn, to: args[0] }); return {}; } });
installModule(require.resolve("../src/services/email.service"), recorder("email"));
installModule(require.resolve("../src/services/whatsapp.service"), recorder("whatsapp"));

// The service works in each organization's own calendar day, and the employee
// fixture below belongs to an IST organization, so "today" is the IST date no
// matter what timezone this machine runs in.
const TODAY = getLocalDateOnly(new Date(), "Asia/Kolkata");
const REST_DAY = [0, 1, 2, 3, 4, 5, 6].filter((d) => d !== TODAY.getUTCDay());

const calls = {};
const track = (name) => {
  calls[name] = (calls[name] || 0) + 1;
};

let db;
const resetDb = () => {
  db = {
    organizations: [],
    employees: [],
    attendance: [],
    holidays: [],
    leaveRequests: [],
    shifts: [],
    notifications: [],
  };
  for (const key in calls) delete calls[key];
};

const inSet = (value, inArr) => !inArr || inArr.includes(value);

const prisma = {
  organization: {
    findMany: async () => {
      track("organization.findMany");
      return db.organizations;
    },
  },
  employee: {
    findMany: async ({ where }) => {
      track("employee.findMany");
      const orgFilter = where.organizationId;
      return db.employees.filter((e) => {
        if (!orgFilter) return true;
        return orgFilter.in ? orgFilter.in.includes(e.organizationId) : e.organizationId === orgFilter;
      });
    },
  },
  attendance: {
    findMany: async ({ where }) => {
      track("attendance.findMany");
      db.lastAttendanceWhere = where;
      return db.attendance.filter((a) => {
        if (!inSet(a.employeeId, where.employeeId?.in)) return false;
        if (where.date?.gte) {
          if (a.date.getTime() < where.date.gte.getTime()) return false;
        } else if (where.date && a.date.getTime() !== where.date.getTime()) return false;
        if (where.checkIn?.not === null && a.checkIn == null) return false;
        return true;
      });
    },
    createMany: async ({ data, skipDuplicates }) => {
      track("attendance.createMany");
      let count = 0;
      for (const row of data) {
        const dup = db.attendance.some((a) => a.employeeId === row.employeeId && a.date.getTime() === row.date.getTime());
        if (dup && skipDuplicates) continue;
        db.attendance.push({ ...row });
        count++;
      }
      return { count };
    },
  },
  companyLeave: {
    findMany: async () => [],
  },
  holiday: {
    findMany: async ({ where }) => {
      track("holiday.findMany");
      return db.holidays.filter((h) => {
        if (!inSet(h.organizationId, where.organizationId?.in) || h.isOptional !== where.isOptional) return false;
        if (where.date?.gte) return h.date.getTime() >= where.date.gte.getTime() && h.date.getTime() <= where.date.lte.getTime();
        return h.date.getTime() === where.date.getTime();
      });
    },
  },
  leaveRequest: {
    findMany: async ({ where }) => {
      track("leaveRequest.findMany");
      return db.leaveRequests.filter((l) => {
        if (!inSet(l.employeeId, where.employeeId?.in) || l.status !== where.status) return false;
        if (where.startDate?.lte && l.startDate.getTime() > where.startDate.lte.getTime()) return false;
        if (where.endDate?.gte && l.endDate.getTime() < where.endDate.gte.getTime()) return false;
        return true;
      });
    },
  },
  shift: {
    findMany: async ({ where }) => {
      track("shift.findMany");
      return db.shifts.filter((s) => inSet(s.id, where.id?.in));
    },
  },
  notification: {
    findMany: async ({ where }) => {
      track("notification.findMany");
      return db.notifications.filter(
        (n) => inSet(n.userId, where.userId?.in) && n.title.includes(where.title.contains) && n.createdAt >= where.createdAt.gte,
      );
    },
    createMany: async ({ data }) => {
      track("notification.createMany");
      for (const row of data) db.notifications.push({ ...row, createdAt: new Date() });
      return { count: data.length };
    },
  },
};

mockPrisma(prisma);
const notificationService = require("../src/services/notification.service");

const employee = (overrides) => ({
  id: "emp-1",
  userId: "user-1",
  organizationId: "org-1",
  branchId: null,
  shiftId: null,
  firstName: "Employee",
  lastName: "One",
  phone: null,
  user: { email: null },
  shift: null,
  organization: { timezone: "Asia/Kolkata" },
  ...overrides,
});

describe("markAbsentEmployees (batched)", () => {
  beforeEach(resetDb);

  it("resolves present, org holiday, branch holiday, leave, week-off and absent in one pass without N+1 queries", async () => {
    db.employees = [
      employee({ id: "present", organizationId: "org-1" }),
      employee({ id: "org-holiday", organizationId: "org-2" }),
      employee({ id: "branch-holiday", organizationId: "org-1", branchId: "br-1" }),
      employee({ id: "other-branch", organizationId: "org-1", branchId: "br-2" }), // same org holiday row is branch-scoped, so this one is NOT covered
      employee({ id: "on-leave", organizationId: "org-1" }),
      employee({ id: "week-off", organizationId: "org-1", shiftId: "shift-1" }),
      employee({ id: "absent-1", organizationId: "org-1" }),
      employee({ id: "absent-2", organizationId: "org-1", shiftId: "shift-2" }),
    ];
    db.attendance = [{ employeeId: "present", date: TODAY, checkIn: new Date(), checkOut: new Date(), status: "PRESENT" }];
    db.holidays = [
      { organizationId: "org-2", branchId: null, date: TODAY, isOptional: false }, // org-wide
      { organizationId: "org-1", branchId: "br-1", date: TODAY, isOptional: false }, // branch-only
    ];
    db.leaveRequests = [{ employeeId: "on-leave", status: "APPROVED", startDate: TODAY, endDate: TODAY }];
    db.shifts = [
      // shift-1 works every day except today, so today is a scheduled rest day for it.
      { id: "shift-1", workingDays: REST_DAY.join(",") },
      // shift-2 works today, so having a shift must not by itself excuse an absence.
      { id: "shift-2", workingDays: [0, 1, 2, 3, 4, 5, 6].join(",") },
    ];

    const result = await notificationService.markAbsentEmployees();

    // other-branch, absent-1 and absent-2 — three genuinely absent employees.
    assert.equal(result.markedCount, 3);
    assert.deepEqual(result.markedEmployees, ["Employee One", "Employee One", "Employee One"]); // names are identical by fixture design; count is what matters
    assert.equal(calls["attendance.findMany"], 1, "existing attendance must be fetched in a single batched query");
    assert.equal(calls["holiday.findMany"], 1);
    assert.equal(calls["leaveRequest.findMany"], 1);
    assert.equal(calls["shift.findMany"], 1, "shifts must be fetched in one batched query, not once per employee");

    const byId = Object.fromEntries(db.attendance.map((a) => [a.employeeId, a.status]));
    assert.equal(byId["org-holiday"], undefined); // holiday — never written
    assert.equal(byId["branch-holiday"], undefined);
    assert.equal(byId["other-branch"], "ABSENT"); // different branch, not covered by the branch-scoped holiday
    assert.equal(byId["on-leave"], undefined);
    assert.equal(byId["week-off"], "WEEK_OFF");
    assert.equal(byId["absent-1"], "ABSENT");
    assert.equal(byId["absent-2"], "ABSENT");
  });

  it("does not double-count or duplicate a day that already has a record", async () => {
    db.employees = [employee({ id: "already-present" })];
    db.attendance = [{ employeeId: "already-present", date: TODAY, status: "PRESENT" }];

    const result = await notificationService.markAbsentEmployees();
    assert.equal(result.markedCount, 0);
    assert.equal(db.attendance.length, 1);
  });

  it("returns immediately without any query when there are no active employees", async () => {
    const result = await notificationService.markAbsentEmployees();
    assert.equal(result.markedCount, 0);
    assert.equal(calls["attendance.findMany"], undefined);
  });
});

describe("markAbsentEmployees timezone handling", () => {
  const IST = { timezone: "Asia/Kolkata" };
  const NEW_YORK = { timezone: "America/New_York" };
  const dateOf = (employeeId) => db.attendance.find((a) => a.employeeId === employeeId)?.date.toISOString().slice(0, 10);
  const statusOf = (employeeId) => db.attendance.find((a) => a.employeeId === employeeId)?.status;

  beforeEach(resetDb);
  afterEach(() => mock.timers.reset());

  it("writes each organization's own calendar day, not one shared server day", async () => {
    // 01:30 on 23 Oct in India, but still the afternoon of 22 Oct in New York.
    mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-22T20:00:00.000Z") });
    db.employees = [
      employee({ id: "in-india", organizationId: "org-in", organization: IST }),
      employee({ id: "in-new-york", organizationId: "org-ny", organization: NEW_YORK }),
    ];

    const result = await notificationService.markAbsentEmployees();

    assert.equal(dateOf("in-india"), "2026-10-23");
    assert.equal(dateOf("in-new-york"), "2026-10-22");
    assert.deepEqual([...result.dates].sort(), ["2026-10-22", "2026-10-23"]);
    assert.equal(result.markedCount, 2);
  });

  it("decides a weekly off by the organization's local weekday", async () => {
    mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-22T20:00:00.000Z") }); // Fri in India, Thu in New York
    db.shifts = [{ id: "mon-thu-sat", workingDays: "1,2,3,4,6" }];
    db.employees = [
      employee({ id: "in-india", organizationId: "org-in", organization: IST, shiftId: "mon-thu-sat" }),
      employee({ id: "in-new-york", organizationId: "org-ny", organization: NEW_YORK, shiftId: "mon-thu-sat" }),
    ];

    await notificationService.markAbsentEmployees();

    assert.equal(statusOf("in-india"), "WEEK_OFF"); // Friday is not a working day
    assert.equal(statusOf("in-new-york"), "ABSENT"); // Thursday is
  });

  for (const hostZone of ["UTC", "Asia/Kolkata", "America/Los_Angeles", "Pacific/Auckland"]) {
    it(`marks the same day when the server runs in ${hostZone}`, async () => {
      const previousZone = process.env.TZ;
      process.env.TZ = hostZone;
      try {
        mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-23T17:45:00.000Z") }); // 23:15 in India
        db.employees = [employee({ id: "in-india", organizationId: "org-in", organization: IST })];

        await notificationService.markAbsentEmployees();

        assert.equal(dateOf("in-india"), "2026-10-23");
      } finally {
        if (previousZone === undefined) delete process.env.TZ;
        else process.env.TZ = previousZone;
      }
    });
  }

  it("on the scheduled run, only marks organizations whose own day has reached 23:00", async () => {
    mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-23T17:45:00.000Z") }); // 23:15 India, 13:45 New York
    db.organizations = [
      { id: "org-in", ...IST },
      { id: "org-ny", ...NEW_YORK },
    ];
    db.employees = [
      employee({ id: "in-india", organizationId: "org-in", organization: IST }),
      employee({ id: "in-new-york", organizationId: "org-ny", organization: NEW_YORK }),
    ];

    const result = await notificationService.markAbsentEmployees(null, { endOfDayOnly: true });

    assert.equal(statusOf("in-india"), "ABSENT");
    assert.equal(statusOf("in-new-york"), undefined);
    assert.equal(result.markedCount, 1);
  });

  it("on the scheduled run, reads no employees while no organization is near its end of day", async () => {
    mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-23T10:00:00.000Z") }); // 15:30 India, 06:00 New York
    db.organizations = [
      { id: "org-in", ...IST },
      { id: "org-ny", ...NEW_YORK },
    ];
    db.employees = [employee({ id: "in-india", organizationId: "org-in", organization: IST })];

    const result = await notificationService.markAbsentEmployees(null, { endOfDayOnly: true });

    assert.equal(result.markedCount, 0);
    assert.equal(calls["employee.findMany"], undefined);
    assert.equal(db.attendance.length, 0);
  });
});

describe("sendMorningCheckInReminders (batched)", () => {
  beforeEach(resetDb);

  it("notifies employees who have not checked in and have no reminder yet today, skips the rest, in fixed-count queries", async () => {
    db.employees = [
      employee({ id: "not-in-yet", userId: "u-1" }),
      employee({ id: "already-in", userId: "u-2" }),
      employee({ id: "already-notified", userId: "u-3" }),
    ];
    db.attendance = [{ employeeId: "already-in", date: undefined, checkIn: new Date() }];
    // The handler groups by each employee's own local "start of today"; give it directly.
    const { getLocalDateOnly } = require("../src/utils/datetime");
    const startOfToday = getLocalDateOnly(new Date(), "Asia/Kolkata");
    db.attendance[0].date = startOfToday;
    db.notifications = [{ userId: "u-3", title: "Morning Shift Punch-In Reminder", createdAt: new Date(startOfToday.getTime() + 1000) }];

    const result = await notificationService.sendMorningCheckInReminders(null, false);

    assert.deepEqual(result.sentUsers, ["Employee (u-1)"]);
    assert.equal(calls["attendance.findMany"], 1);
    assert.equal(calls["notification.findMany"], 1);
    assert.equal(calls["notification.createMany"], 1);
    assert.equal(db.notifications.filter((n) => n.userId === "u-1").length, 1);
  });

  it("skips the database entirely when no employee is inside the reminder window", async () => {
    // Shift starts 12 hours from now (IST, the fixture organization's zone) — never inside the ±1h window.
    // A fixed "23:59" fell inside the window whenever the suite ran between ~22:59 and ~00:59 IST.
    const farStart = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(Date.now() + 12 * 3600 * 1000));
    const farShift = { name: "Night", startTime: farStart, workingDays: "0,1,2,3,4,5,6" };
    db.employees = [employee({ id: "far", userId: "u-9", shift: farShift })];

    const result = await notificationService.sendMorningCheckInReminders(null, true);

    assert.equal(result.sentCount, 0);
    assert.equal(calls["attendance.findMany"], undefined);
    assert.equal(calls["notification.findMany"], undefined);
  });

  it("does not treat an Any-time shift as a 09:00 punch-in reminder", async () => {
    db.employees = [employee({
      id: "any-time",
      userId: "u-any-time",
      shift: { name: "Cinematograph", flexiblePunching: true, workingDays: "0,1,2,3,4,5,6" },
    })];

    const result = await notificationService.sendMorningCheckInReminders(null, true);

    assert.equal(result.sentCount, 0);
    assert.equal(calls["attendance.findMany"], undefined);
    assert.equal(calls["notification.findMany"], undefined);
  });
});

describe("sendEveningCheckOutReminders (batched)", () => {
  beforeEach(resetDb);

  it("notifies only employees who checked in but have not checked out, skipping anyone already notified", async () => {
    const { getLocalDateOnly } = require("../src/utils/datetime");
    const startOfToday = getLocalDateOnly(new Date(), "Asia/Kolkata");

    db.employees = [
      employee({ id: "still-working", userId: "u-1" }),
      employee({ id: "already-out", userId: "u-2" }),
      employee({ id: "never-in", userId: "u-3" }),
      employee({ id: "already-notified", userId: "u-4" }),
    ];
    db.attendance = [
      { employeeId: "still-working", date: startOfToday, checkIn: new Date(), checkOut: null },
      { employeeId: "already-out", date: startOfToday, checkIn: new Date(), checkOut: new Date() },
      { employeeId: "already-notified", date: startOfToday, checkIn: new Date(), checkOut: null },
    ];
    db.notifications = [{ userId: "u-4", title: "Shift Completion & Punch-Out Reminder", createdAt: new Date(startOfToday.getTime() + 1000) }];

    const result = await notificationService.sendEveningCheckOutReminders(null, false);

    assert.deepEqual(result.sentUsers, ["Employee (u-1)"]);
    assert.equal(calls["attendance.findMany"], 1);
    assert.equal(calls["notification.findMany"], 1);
  });

  it("does not send a fixed end-of-shift reminder for an Any-time shift", async () => {
    const startOfToday = getLocalDateOnly(new Date(), "Asia/Kolkata");
    db.employees = [employee({
      id: "any-time",
      userId: "u-any-time",
      shift: { name: "Cinematograph", flexiblePunching: true, workingDays: "0,1,2,3,4,5,6" },
    })];
    db.attendance = [{ employeeId: "any-time", date: startOfToday, checkIn: new Date(), checkOut: null }];

    const result = await notificationService.sendEveningCheckOutReminders(null, true);

    assert.equal(result.sentCount, 0);
    assert.equal(calls["attendance.findMany"], undefined);
    assert.equal(calls["notification.findMany"], undefined);
  });
});

describe("punch reminders: delivery and query bounds", () => {
  beforeEach(() => {
    resetDb();
    sent.length = 0;
  });

  it("sends the punch-out reminder by email and WhatsApp too, only to people still punched in", async () => {
    const startOfToday = getLocalDateOnly(new Date(), "Asia/Kolkata");
    db.employees = [
      employee({ id: "still-working", userId: "u-1", phone: "919876543210", user: { email: "a@x.com" } }),
      employee({ id: "already-out", userId: "u-2", phone: "919876500000", user: { email: "b@x.com" } }),
    ];
    db.attendance = [
      { employeeId: "still-working", date: startOfToday, checkIn: new Date(), checkOut: null },
      { employeeId: "already-out", date: startOfToday, checkIn: new Date(), checkOut: new Date() },
    ];

    const result = await notificationService.sendEveningCheckOutReminders(null, false);

    assert.deepEqual(result.sentUsers, ["Employee (u-1)"]);
    assert.deepEqual(
      sent.map((s) => [s.channel, s.fn, s.to]),
      [
        ["email", "sendShiftEndReminderEmail", "a@x.com"],
        ["whatsapp", "sendShiftEndReminderWhatsApp", "919876543210"],
      ],
    );
  });

  it("sends the punch-in reminder by in-app, email and WhatsApp to people who have not punched in", async () => {
    db.employees = [employee({ id: "late", userId: "u-9", phone: "919800000000", user: { email: "late@x.com" } })];

    const result = await notificationService.sendMorningCheckInReminders(null, false);

    assert.deepEqual(result.sentUsers, ["Employee (u-9)"]);
    assert.equal(db.notifications.length, 1);
    assert.deepEqual(sent.map((s) => s.channel).sort(), ["email", "whatsapp"]);
  });

  it("only reads attendance from today onward, never the whole history", async () => {
    db.employees = [employee({ id: "e1", userId: "u-1" })];
    await notificationService.sendMorningCheckInReminders(null, false);
    assert.ok(db.lastAttendanceWhere.date?.gte instanceof Date, "morning lookup must be date-bounded");

    db.lastAttendanceWhere = null;
    await notificationService.sendEveningCheckOutReminders(null, false);
    assert.ok(db.lastAttendanceWhere.date?.gte instanceof Date, "evening lookup must be date-bounded");
  });
});

describe("punch-in reminder skips people who are not expected to punch", () => {
  beforeEach(() => {
    resetDb();
    sent.length = 0;
  });

  it("sends nothing to someone on approved leave or a holiday, but still reminds everyone else", async () => {
    const today = getLocalDateOnly(new Date(), "Asia/Kolkata");
    db.employees = [
      employee({ id: "on-leave", userId: "u-1" }),
      employee({ id: "branch-holiday", userId: "u-2", branchId: "b-1" }),
      employee({ id: "other-branch", userId: "u-3", branchId: "b-2" }),
      employee({ id: "working", userId: "u-4" }),
    ];
    db.leaveRequests = [{ employeeId: "on-leave", status: "APPROVED", startDate: today, endDate: today }];
    db.holidays = [{ organizationId: "org-1", branchId: "b-1", date: today, isOptional: false }];

    const result = await notificationService.sendMorningCheckInReminders(null, false);

    assert.deepEqual(result.sentUsers.sort(), ["Employee (u-3)", "Employee (u-4)"]);
    assert.deepEqual(db.notifications.map((n) => n.userId).sort(), ["u-3", "u-4"]);
  });

  it("a company-wide holiday skips everyone in that company", async () => {
    const today = getLocalDateOnly(new Date(), "Asia/Kolkata");
    db.employees = [employee({ id: "a", userId: "u-1" }), employee({ id: "b", userId: "u-2" })];
    db.holidays = [{ organizationId: "org-1", branchId: null, date: today, isOptional: false }];

    const result = await notificationService.sendMorningCheckInReminders(null, false);

    assert.equal(result.sentCount, 0);
  });
});
