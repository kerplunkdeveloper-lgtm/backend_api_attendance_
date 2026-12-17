const prisma = require("../config/database");
const leaveService = require("./leave.service");
const permissionService = require("./permission.service");
const workFromHomeService = require("./work-from-home.service");
const correctionService = require("./correction.service");
const overtimeService = require("./overtime.service");
const expenseService = require("./expense.service");
const { DEFAULT_TIMEZONE, getLocalMidnightInstant, parseTimeToMinutes } = require("../utils/datetime");

const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const clean = (value, max = 1000) => String(value || "").trim().slice(0, max);
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const EXPENSE_CATEGORIES = ["TRAVEL", "CLIENT_ENTERTAINMENT", "FUEL", "INTERNET", "LEARNING", "OTHER"];

const normalized = (value) => clean(value, 120).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const isoDate = (value, label) => {
  const text = clean(value, 32);
  if (!DATE_PATTERN.test(text) || Number.isNaN(new Date(`${text}T00:00:00.000Z`).getTime())) throw fail(`${label} must be a date in YYYY-MM-DD format.`);
  return text;
};
const optionalTime = (value, label) => {
  if (value === undefined || value === null || value === "") return null;
  const text = clean(value, 5);
  if (!TIME_PATTERN.test(text)) throw fail(`${label} must be a time in HH:MM 24-hour format.`);
  return text;
};
// Every preview below is a plain description of what would be submitted. The
// caller (ai.service) stores it as a one-time pending action; nothing here is
// written until the user presses Confirm, which calls the same function with
// confirmation set by the server, never by the model.
const confirmed = (args) => args.confirmation === "CONFIRM";

async function getLeaveTypes(user) {
  const rows = await prisma.leaveType.findMany({
    where: { organizationId: user.organizationId, isActive: true },
    select: { id: true, name: true, code: true, isPaid: true, daysAllowed: true },
    orderBy: { name: "asc" },
  });
  return rows;
}

async function resolveLeaveType(user, value) {
  const requested = normalized(value);
  if (!requested) throw fail("Tell me the leave type, for example Casual Leave or CL.");
  const rows = await getLeaveTypes(user);
  const match = rows.find((row) => normalized(row.name) === requested || normalized(row.code) === requested);
  if (!match) return { rows };
  return { match, rows };
}

async function applyLeave(user, args = {}) {
  const resolved = await resolveLeaveType(user, args.leaveType);
  if (!resolved.match) return { requiresLeaveTypeChoice: true, availableLeaveTypes: resolved.rows, message: "I could not match that leave type. Choose one of the available leave types and send it again." };
  const startDate = clean(args.startDate, 32);
  const endDate = clean(args.endDate || args.startDate, 32);
  const reason = clean(args.reason);
  if (!startDate || !endDate || reason.length < 3) throw fail("Leave date, end date, and a reason are required.");
  const preview = { requestType: "LEAVE", employee: "self", leaveType: { id: resolved.match.id, name: resolved.match.name, code: resolved.match.code }, startDate, endDate, totalDays: args.totalDays ?? null, halfDayPeriod: args.halfDayPeriod || null, reason };
  if (!confirmed(args)) return { requiresConfirmation: true, preview, message: `I am ready to submit this leave request for ${startDate} to ${endDate}. Press Confirm (or reply CONFIRM) to submit it.` };
  const request = await leaveService.createLeaveRequest(user.id, user.organizationId, { leaveTypeId: resolved.match.id, startDate, endDate, totalDays: args.totalDays, halfDayPeriod: args.halfDayPeriod, reason }, user.role);
  return { submitted: true, requestType: "LEAVE", message: "Leave request submitted for approval.", request };
}

async function applyPermission(user, args = {}) {
  const date = clean(args.date, 32);
  const reason = clean(args.reason);
  const startTime = args.startTime ? clean(args.startTime, 5) : undefined;
  const endTime = args.endTime ? clean(args.endTime, 5) : undefined;
  const hours = args.hours === undefined || args.hours === null ? undefined : Number(args.hours);
  if (!date || reason.length < 3) throw fail("Permission date and a reason are required.");
  if ((!startTime || !endTime) && !(Number.isFinite(hours) && hours > 0)) throw fail("Give either start and end time or the number of permission hours.");
  const preview = { requestType: "PERMISSION", employee: "self", date, startTime: startTime || null, endTime: endTime || null, hours: hours ?? null, reason };
  if (!confirmed(args)) return { requiresConfirmation: true, preview, message: `I am ready to submit this permission request for ${date}. Press Confirm (or reply CONFIRM) to submit it.` };
  const request = await permissionService.apply(user.organizationId, user.id, { date, startTime, endTime, hours, reason });
  return { submitted: true, requestType: "PERMISSION", message: "Permission request submitted for approval.", request };
}

async function applyWorkFromHome(user, args = {}) {
  const startDate = isoDate(args.startDate, "Start date");
  const endDate = isoDate(args.endDate || args.startDate, "End date");
  if (endDate < startDate) throw fail("End date cannot be before start date.");
  const reason = clean(args.reason);
  if (reason.length < 3) throw fail("Please give a reason for working from home.");
  const preview = { requestType: "WORK_FROM_HOME", employee: "self", startDate, endDate, reason };
  if (!confirmed(args)) return { requiresConfirmation: true, preview, message: `I am ready to submit a Work From Home request for ${startDate}${endDate !== startDate ? ` to ${endDate}` : ""}. Press Confirm (or reply CONFIRM) to submit it.` };
  const request = await workFromHomeService.createRequest(user.id, user.organizationId, { startDate, endDate, reason });
  return { submitted: true, requestType: "WORK_FROM_HOME", message: "Work From Home request submitted for approval.", request };
}

async function applyAttendanceCorrection(user, args = {}) {
  const date = isoDate(args.date, "Attendance date");
  const checkInTime = optionalTime(args.checkInTime, "Punch-in time");
  const checkOutTime = optionalTime(args.checkOutTime, "Punch-out time");
  if (!checkInTime && !checkOutTime) throw fail("Tell me the correct punch-in time, punch-out time, or both.");
  if (checkInTime && checkOutTime && parseTimeToMinutes(checkOutTime) <= parseTimeToMinutes(checkInTime)) throw fail("Punch-out time must be after punch-in time.");
  const reason = clean(args.reason);
  if (reason.length < 3) throw fail("A reason is required for an attendance correction.");
  const preview = { requestType: "ATTENDANCE_CORRECTION", employee: "self", date, checkInTime, checkOutTime, reason };
  if (!confirmed(args)) return { requiresConfirmation: true, preview, message: `I am ready to request an attendance correction for ${date}. Press Confirm (or reply CONFIRM) to submit it.` };
  const timezone = user.organization?.timezone || DEFAULT_TIMEZONE;
  const midnight = getLocalMidnightInstant(new Date(`${date}T00:00:00.000Z`), timezone);
  const at = (time) => time ? new Date(midnight.getTime() + parseTimeToMinutes(time) * 60000).toISOString() : undefined;
  const request = await correctionService.createCorrectionRequest(user.id, user.organizationId, { date, requestedCheckIn: at(checkInTime), requestedCheckOut: at(checkOutTime), reason });
  return { submitted: true, requestType: "ATTENDANCE_CORRECTION", message: "Attendance correction submitted for review.", request };
}

async function applyOvertime(user, args = {}) {
  const date = isoDate(args.date, "Overtime date");
  const startTime = optionalTime(args.startTime, "Start time");
  const endTime = optionalTime(args.endTime, "End time");
  if (!startTime || !endTime) throw fail("Overtime needs a start time and an end time.");
  if (parseTimeToMinutes(endTime) <= parseTimeToMinutes(startTime)) throw fail("Overtime end time must be after the start time.");
  const reason = clean(args.reason);
  if (reason.length < 3) throw fail("A reason is required for overtime.");
  const preview = { requestType: "OVERTIME", employee: "self", date, startTime, endTime, minutes: parseTimeToMinutes(endTime) - parseTimeToMinutes(startTime), reason };
  if (!confirmed(args)) return { requiresConfirmation: true, preview, message: `I am ready to request overtime on ${date} from ${startTime} to ${endTime}. Press Confirm (or reply CONFIRM) to submit it.` };
  const request = await overtimeService.requestOvertime(user.organizationId, user.id, { date, startTime, endTime, reason });
  return { submitted: true, requestType: "OVERTIME", message: "Overtime request submitted for approval.", request };
}

async function applyExpenseClaim(user, args = {}) {
  if (!user.employee?.id) throw fail("Your employee profile is not available.", 404);
  const category = clean(args.category, 40).toUpperCase().replace(/[ -]+/g, "_");
  if (!EXPENSE_CATEGORIES.includes(category)) throw fail(`Expense category must be one of: ${EXPENSE_CATEGORIES.join(", ")}.`);
  const amount = Number(args.amount);
  if (!Number.isFinite(amount) || amount <= 0) throw fail("Expense amount must be a positive number.");
  const date = isoDate(args.date, "Expense date");
  const title = clean(args.title, 120);
  if (title.length < 3) throw fail("Give the expense a short title.");
  const description = clean(args.description, 1000) || null;
  const preview = { requestType: "EXPENSE", employee: "self", category, amount: Math.round(amount * 100) / 100, date, title, description, receipt: "Not attached — add a receipt from the Expenses page if your policy requires one." };
  if (!confirmed(args)) return { requiresConfirmation: true, preview, message: `I am ready to submit a ${category} expense claim of ${preview.amount} for ${date}. Press Confirm (or reply CONFIRM) to submit it.` };
  const request = await expenseService.createExpenseClaim(user.organizationId, user.employee.id, { category, amount: preview.amount, date, title, description });
  return { submitted: true, requestType: "EXPENSE", message: "Expense claim submitted for approval. Attach a receipt from the Expenses page if needed.", request };
}

async function cancelMyLeave(user, args = {}) {
  if (!user.employee?.id) throw fail("Your employee profile is not available.", 404);
  const requestId = clean(args.requestId, 80);
  if (!requestId) throw fail("Tell me which leave request to cancel. Ask for your leave history to see the request IDs.");
  const request = await prisma.leaveRequest.findFirst({
    where: { id: requestId, organizationId: user.organizationId, employeeId: user.employee.id },
    select: { id: true, status: true, startDate: true, endDate: true, totalDays: true, leaveType: { select: { name: true } } },
  });
  // Only the caller's own requests: the AI never cancels on someone else's behalf.
  if (!request) throw fail("That leave request was not found among your own requests.", 404);
  if (!["PENDING", "APPROVED"].includes(request.status)) throw fail(`This leave request is already ${request.status.toLowerCase()}.`);
  const preview = { requestType: "LEAVE_CANCELLATION", employee: "self", requestId: request.id, leaveType: request.leaveType?.name || "Leave", startDate: request.startDate.toISOString().slice(0, 10), endDate: request.endDate.toISOString().slice(0, 10), days: Number(request.totalDays || 0), currentStatus: request.status };
  if (!confirmed(args)) return { requiresConfirmation: true, preview, message: `I am ready to cancel your ${preview.leaveType} from ${preview.startDate} to ${preview.endDate}. Press Confirm (or reply CONFIRM) to cancel it.` };
  const result = await leaveService.cancelLeaveRequest(request.id, user.organizationId, user.id, "EMPLOYEE");
  return { submitted: true, requestType: "LEAVE_CANCELLATION", message: "Leave request cancelled.", request: result };
}

module.exports = { getLeaveTypes, applyLeave, applyPermission, applyWorkFromHome, applyAttendanceCorrection, applyOvertime, applyExpenseClaim, cancelMyLeave, EXPENSE_CATEGORIES };
