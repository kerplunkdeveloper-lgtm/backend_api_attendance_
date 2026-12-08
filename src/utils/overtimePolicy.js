const { parseTimeToMinutes } = require("./datetime");

const formatMinutesAsTime = (minutes) => {
  const normalized = ((minutes % 1440) + 1440) % 1440;
  return `${String(Math.floor(normalized / 60)).padStart(2, "0")}:${String(normalized % 60).padStart(2, "0")}`;
};

const isAfterShiftEnd = (shift, candidateTime) => {
  const shiftStart = parseTimeToMinutes(shift?.startTime);
  const shiftEnd = parseTimeToMinutes(shift?.endTime);
  const candidate = parseTimeToMinutes(candidateTime);
  if (shiftStart === null || shiftEnd === null || candidate === null) return false;

  // For an overnight shift, the post-shift window runs from endTime up to the
  // next occurrence of startTime. Otherwise it runs from endTime to midnight.
  const overnight = shiftEnd <= shiftStart;
  return overnight
    ? candidate > shiftEnd && candidate < shiftStart
    : candidate > shiftEnd;
};

const resolveEligibleOvertimeStart = (shift, bufferMinutes = 60) => {
  if (!shift?.endTime || shift.flexiblePunching) return null;
  const configured = shift.overtimeStartTime;
  if (configured) return isAfterShiftEnd(shift, configured) ? configured : null;
  const end = parseTimeToMinutes(shift.endTime);
  if (end === null) return null;
  const fallback = formatMinutesAsTime(end + bufferMinutes);
  return isAfterShiftEnd(shift, fallback) ? fallback : null;
};

module.exports = { formatMinutesAsTime, isAfterShiftEnd, resolveEligibleOvertimeStart };
