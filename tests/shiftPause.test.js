const test = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma, stubSideEffects } = require("./helpers/mockPrisma");

stubSideEffects();

let employee;
let attendance;
let createdEvents;

const update = async ({ data }) => {
  attendance = { ...attendance, ...data };
  return attendance;
};
const createEvent = async ({ data }) => {
  createdEvents.push(data);
  return { id: `event-${createdEvents.length}`, ...data };
};

mockPrisma({
  organization: { findUnique: async () => ({ timezone: "UTC" }) },
  employee: { findFirst: async () => employee },
  attendancePolicy: { findUnique: async () => ({}) },
  branch: { findMany: async () => [] },
  attendance: { findUnique: async () => attendance, findFirst: async () => null, update },
  attendanceEvent: { create: createEvent },
  $transaction: async (callback) => callback({ attendance: { update }, attendanceEvent: { create: createEvent } }),
});

const { startBreak, startShiftPause, endShiftPause } = require("../src/services/attendance.service");
const { evaluateAttendanceAgainstShift } = require("../src/utils/shiftCalculator");
const { planAttendance } = require("../scripts/move-flex-pauses");

const reset = ({ flexible = true, events = [] } = {}) => {
  employee = { id: "emp-1", userId: "user-1", organizationId: "org-1", flexiblePunching: flexible };
  attendance = { id: "att-1", status: "PRESENT", checkIn: new Date(Date.now() - 3_600_000), checkOut: null, breakMinutes: 4, lunchMinutes: 0, pausedMinutes: 0, events };
  createdEvents = [];
};
const args = () => ({ userId: "user-1", organizationId: "org-1", timestamp: new Date().toISOString() });

test("a shift pause is recorded separately and never added to break time", async () => {
  reset();
  await startShiftPause(args());
  assert.equal(createdEvents[0].type, "PAUSE_START");

  attendance.events = [{ type: "PAUSE_START", timestamp: new Date(Date.now() - 10 * 60_000) }];
  const result = await endShiftPause(args());
  assert.equal(createdEvents[1].type, "PAUSE_END");
  assert.equal(result.totalPausedMinutes, 10);
  assert.equal(result.totalBreakMinutes, 4);
});

test("only flexible shifts can pause, and a paused shift cannot also start a break", async () => {
  reset({ flexible: false });
  await assert.rejects(() => startShiftPause(args()), /only on flexible shifts/);

  reset({ events: [{ type: "PAUSE_START", timestamp: new Date() }] });
  await assert.rejects(() => startBreak(args()), /Continue the shift first/);
});

test("paused time is not counted as worked time", () => {
  const metrics = evaluateAttendanceAgainstShift(
    { startTime: "09:00", endTime: "18:00", flexiblePunching: true },
    "2026-12-01T09:00:00Z",
    "2026-12-01T18:00:00Z",
    15,
    { lunchMinutes: 30, pausedMinutes: 60, timeZone: "UTC" },
  );
  assert.equal(metrics.workingMinutes, 540 - 15 - 30 - 60);
  assert.equal(metrics.breakMinutes, 15);
});

test("old flex-shift breaks move to pause without exceeding the recorded break total", () => {
  const event = (id, type, time) => ({ id, type, timestamp: `2026-12-01T${time}:00Z` });
  const plan = planAttendance({
    breakMinutes: 12,
    events: [
      event("a", "BREAK_START", "10:00"), event("b", "BREAK_END", "10:10"),
      event("c", "BREAK_START", "11:00"), event("d", "BREAK_END", "11:05"),
      event("e", "BREAK_START", "12:00"),
    ],
  });
  assert.deepEqual(plan, { minutes: 12, startIds: ["a", "c", "e"], endIds: ["b", "d"] });
});
