/** Pure rules for one employee's day-by-day attendance log. Dates are "YYYY-MM-DD" keys. */

const addDays = (key, days) => {
  const date = new Date(`${key}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};

const within = (key, from, to) => key >= from && key <= to;

/**
 * Days between start and end that have no attendance row, with what each one was.
 * Holiday beats week off, week off beats leave; a past working day with nothing is absent.
 */
const missingDays = ({ start, end, todayKey, occupied, workingDays, holidays = [], closures = [], leaves = [] }) => {
  const days = [];
  for (let key = start; key <= end; key = addDays(key, 1)) {
    if (occupied.has(key)) continue;
    const holiday = holidays.find((item) => item.date === key);
    const closure = closures.find((item) => within(key, item.from, item.to));
    if (holiday || closure) {
      days.push({ key, status: "HOLIDAY", holidayName: holiday?.name || closure.name, holidayType: holiday ? "HOLIDAY" : "COMPANY_LEAVE" });
      continue;
    }
    if (workingDays.length && !workingDays.includes(new Date(`${key}T00:00:00Z`).getUTCDay())) {
      days.push({ key, status: "WEEK_OFF" });
      continue;
    }
    const leave = leaves.find((item) => within(key, item.from, item.to));
    if (leave) {
      days.push({ key, status: "ON_LEAVE", leaveType: leave.leaveType });
      continue;
    }
    // Without a shift calendar a blank day cannot be called absent; today is not over yet.
    if (workingDays.length && key < todayKey) days.push({ key, status: "ABSENT" });
  }
  return days;
};

/** Counts for the summary strip, e.g. [{ label: "Present", count: 18 }]. */
const summarizeDays = (rows) => {
  const names = { PRESENT: "Present", LATE: "Late", WORK_FROM_HOME: "WFH", HALF_DAY: "Half day", SHORT_HOURS: "Short hours", ABSENT: "Absent", ON_LEAVE: "Leave", WEEK_OFF: "Week off", HOLIDAY: "Holiday" };
  const counts = new Map();
  for (const row of rows) {
    let label = names[row.status] || row.status;
    if (row.checkIn && !row.checkOut) label = "Not punched out";
    else if (row.status === "ON_LEAVE" && row.leaveType) {
      const code = String(row.leaveType.code || "").toUpperCase();
      label = row.leaveType.isPaid === false && code === "LWP" ? "LOP" : code || "Leave";
    }
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  return [...counts].map(([label, count]) => ({ label, count }));
};

module.exports = { addDays, missingDays, summarizeDays };
