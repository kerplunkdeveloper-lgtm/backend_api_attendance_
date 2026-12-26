const { it } = require("node:test");
const assert = require("node:assert/strict");
const { missingDays, summarizeDays } = require("../src/utils/attendanceCalendar");

const cl = { code: "CL", isPaid: true };

it("fills every blank day with what it was", () => {
  const days = missingDays({
    start: "2026-12-01", end: "2026-12-08", todayKey: "2026-12-08",
    occupied: new Set(["2026-12-01"]),
    workingDays: [1, 2, 3, 4, 5, 6],
    holidays: [{ date: "2026-12-03", name: "Founders day" }],
    leaves: [{ from: "2026-12-04", to: "2026-12-04", leaveType: cl }],
  });
  assert.deepEqual(days.map((d) => [d.key.slice(8), d.status]), [
    ["02", "ABSENT"], ["03", "HOLIDAY"], ["04", "ON_LEAVE"], ["05", "ABSENT"], ["06", "WEEK_OFF"], ["07", "ABSENT"],
  ]);
});

it("does not guess absence without a shift calendar", () => {
  assert.deepEqual(missingDays({ start: "2026-12-01", end: "2026-12-03", todayKey: "2026-12-10", occupied: new Set(), workingDays: [] }), []);
});

it("counts CL, LOP and missed punch-outs separately", () => {
  const summary = summarizeDays([
    { status: "PRESENT", checkIn: 1, checkOut: 1 },
    { status: "ABSENT", checkIn: 1, checkOut: null },
    { status: "ON_LEAVE", leaveType: cl },
    { status: "ON_LEAVE", leaveType: { code: "LWP", isPaid: false } },
  ]);
  assert.deepEqual(summary.map((s) => s.label), ["Present", "Not punched out", "CL", "LOP"]);
});
