/**
 * One-time data fix: on flexible shifts the old "Pause shift" button was saved as a
 * break. Moves those BREAK events to PAUSE events and the minutes to pausedMinutes.
 * Worked hours do not change.
 *
 *   node scripts/move-flex-pauses.js --before=<deploy time, ISO>            (dry run)
 *   node scripts/move-flex-pauses.js --before=<deploy time, ISO> --apply
 *
 * --before protects real breaks taken after the separate buttons went live.
 * Attendance with an approved break correction is left alone and listed.
 */
require("dotenv").config();
const prisma = require("../src/config/database");

const planAttendance = (attendance) => {
  const events = [...attendance.events].sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
  let start = null;
  let pairedMinutes = 0;
  for (const event of events) {
    if (event.type === "BREAK_START") start = event;
    else if (event.type === "BREAK_END" && start) {
      pairedMinutes += Math.floor((new Date(event.timestamp) - new Date(start.timestamp)) / 60000);
      start = null;
    }
  }
  // Never move more than the day actually has recorded as break.
  const minutes = Math.max(0, Math.min(pairedMinutes, Number(attendance.breakMinutes || 0)));
  return {
    minutes,
    startIds: events.filter((e) => e.type === "BREAK_START").map((e) => e.id),
    endIds: events.filter((e) => e.type === "BREAK_END").map((e) => e.id),
  };
};

const main = async () => {
  const apply = process.argv.includes("--apply");
  const before = new Date((process.argv.find((a) => a.startsWith("--before=")) || "").slice("--before=".length));
  if (Number.isNaN(before.getTime())) throw new Error("Pass --before=<deploy time>, for example --before=2027-01-01T00:00:00+05:30");

  // Only columns that exist before the migration, so the dry run works on an old schema too.
  const rows = await prisma.attendance.findMany({
    where: {
      OR: [{ shift: { flexiblePunching: true } }, { employee: { flexiblePunching: true } }],
      AND: [
        { events: { some: { type: "BREAK_START" } } },
        { events: { none: { type: { in: ["BREAK_START", "BREAK_END"] }, timestamp: { gte: before } } } },
      ],
    },
    select: {
      id: true,
      date: true,
      breakMinutes: true,
      employee: { select: { employeeCode: true } },
      events: { where: { type: { in: ["BREAK_START", "BREAK_END"] } }, select: { id: true, type: true, timestamp: true } },
      corrections: { where: { status: "APPROVED", requestedBreakMinutes: { not: null } }, select: { id: true } },
    },
    orderBy: { date: "asc" },
  });

  let moved = 0;
  let skipped = 0;
  for (const row of rows) {
    const label = `${row.date.toISOString().slice(0, 10)} ${row.employee?.employeeCode || row.id}`;
    if (row.corrections.length) {
      skipped += 1;
      console.log(`SKIP ${label}: break was corrected by approval, check by hand`);
      continue;
    }
    const plan = planAttendance(row);
    console.log(`${apply ? "MOVE" : "WOULD MOVE"} ${label}: ${plan.minutes} of ${row.breakMinutes} break minute(s) to pause`);
    moved += 1;
    if (!apply) continue;
    await prisma.$transaction([
      prisma.attendanceEvent.updateMany({ where: { id: { in: plan.startIds } }, data: { type: "PAUSE_START" } }),
      prisma.attendanceEvent.updateMany({ where: { id: { in: plan.endIds } }, data: { type: "PAUSE_END" } }),
      prisma.attendance.update({ where: { id: row.id }, data: { breakMinutes: { decrement: plan.minutes }, pausedMinutes: { increment: plan.minutes } }, select: { id: true } }),
    ]);
  }
  console.log(`${apply ? "Moved" : "Dry run:"} ${moved} attendance day(s), skipped ${skipped}.`);
};

if (require.main === module) {
  main()
    .catch((error) => { console.error(error.message); process.exitCode = 1; })
    .finally(() => prisma.$disconnect());
}

module.exports = { planAttendance };
