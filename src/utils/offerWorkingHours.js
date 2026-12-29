const prisma = require("../config/database");
const { workingDaysFromWeeklyOff } = require("./policyValidation");

const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

const parseWorkingDays = (value) => [...new Set(String(value ?? "").split(",").map(Number).filter((day) => Number.isInteger(day) && day >= 0 && day <= 6))].sort((a, b) => a - b);

const formatWorkingDays = (days) => {
  if (!days.length) return "as scheduled";
  if (days.length > 1 && days.every((day, index) => index === 0 || day === days[index - 1] + 1)) {
    return `${WEEKDAY_NAMES[days[0]]} to ${WEEKDAY_NAMES[days[days.length - 1]]}`;
  }
  return days.map((day) => WEEKDAY_NAMES[day]).join(", ");
};

const formatShiftTime = (value) => {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value || ""));
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return `${String(hour % 12 || 12).padStart(2, "0")}:${match[2]} ${hour < 12 ? "AM" : "PM"}`;
};

/** Uses the candidate's assigned shift, then the organization's weekly-off policy. */
async function offerWorkingHours(organizationId, candidate, knownPolicy = null) {
  const [policy, shift] = await Promise.all([
    knownPolicy
      ? Promise.resolve(knownPolicy)
      : prisma.attendancePolicy.findUnique({ where: { organizationId }, select: { weeklyOffDays: true } }),
    candidate?.shiftId
      ? prisma.shift.findFirst({ where: { id: candidate.shiftId, organizationId }, select: { startTime: true, endTime: true, workingDays: true } })
      : Promise.resolve(null),
  ]);
  const days = parseWorkingDays(shift?.workingDays || workingDaysFromWeeklyOff(policy?.weeklyOffDays ?? "0"));
  const start = formatShiftTime(shift?.startTime);
  const end = formatShiftTime(shift?.endTime);
  const hours = start && end ? `${start} - ${end}` : "09:00 AM - 06:00 PM";
  return `${hours} (${formatWorkingDays(days)})`;
}

module.exports = { offerWorkingHours, formatWorkingDays, formatShiftTime };
