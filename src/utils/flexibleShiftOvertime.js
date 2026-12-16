const { getLocalMidnightInstant, isOvernightShift, parseTimeToMinutes } = require("./datetime");

const resolvePunchVerifiedOtStart = ({ isFlexibleShift, requestCreatedAt, attendanceDate, plannedStartTime, shift, timeZone }) => {
  if (isFlexibleShift || !attendanceDate || !plannedStartTime) return new Date(requestCreatedAt);
  const startMinutes = parseTimeToMinutes(plannedStartTime);
  if (startMinutes === null) return new Date(requestCreatedAt);

  const shiftStartMinutes = parseTimeToMinutes(shift?.startTime);
  const nextDay = isOvernightShift(shift) && shiftStartMinutes !== null && startMinutes < shiftStartMinutes;
  const eligibleDate = new Date(attendanceDate);
  if (nextDay) eligibleDate.setUTCDate(eligibleDate.getUTCDate() + 1);
  return new Date(getLocalMidnightInstant(eligibleDate, timeZone).getTime() + startMinutes * 60000);
};

const calculatePunchVerifiedOtMinutes = ({ requestedMinutes, requestedAt, checkOutAt }) => {
  const requestTime = new Date(requestedAt).getTime();
  const checkoutTime = new Date(checkOutAt).getTime();
  const requested = Number(requestedMinutes);
  if (!Number.isFinite(requestTime) || !Number.isFinite(checkoutTime) || checkoutTime <= requestTime || !Number.isFinite(requested)) return 0;

  // Overtime policy counts the full eligible window; break events do not reduce OT.
  const actualMinutes = Math.floor((checkoutTime - requestTime) / 60000);
  return Math.min(Math.max(0, Math.floor(requested)), Math.max(0, actualMinutes));
};

module.exports = { calculatePunchVerifiedOtMinutes, resolvePunchVerifiedOtStart };
