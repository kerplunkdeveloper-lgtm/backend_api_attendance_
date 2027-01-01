const prisma = require("../config/database");
const { WORKING_STATUSES } = require("../utils/employeeStatus");
const { addDays, missingDays, summarizeDays } = require("../utils/attendanceCalendar");
const { verifyGeofence, officeOnlyRejection, hasCoordinatePair } = require("../utils/geofence");

// Work modes that are, by definition, away from the office. They are exempt
// from "office only" punch-in (WFH still needs policy.allowWfh).
const SPECIAL_WORK_MODES = ["WORK_FROM_HOME", "CLIENT_VISIT", "TRAVEL", "SHOOT"];
const {
  calculateLateMinutes,
  evaluateAttendanceAgainstShift,
  formatMinutes,
  formatDurationSeconds,
} = require("../utils/shiftCalculator");
const {
  DEFAULT_TIMEZONE,
  getLocalDateOnly,
  getLocalDayOfWeek,
  getZonedParts,
  isOvernightShift,
  getLocalMinutesOfDay,
  parseTimeToMinutes,
} = require("../utils/datetime");
const { assertPunchTimestamp } = require("../utils/punchTime");
const { parsePagination } = require("../utils/pagination");
const { resolvePunchLocation } = require("../utils/reverseGeocode");
const shootRequestService = require("./shoot-request.service");
const correctionLogService = require("./correction-log.service");
const notificationService = require("./notification.service");
const deviceService = require("./device.service");
const { presentEmployeeImage } = require("../utils/privateMediaUrls");
const { publishAttendanceUpdate } = require("../realtime/chatWs");
const { calculatePunchVerifiedOtMinutes, resolvePunchVerifiedOtStart } = require("../utils/flexibleShiftOvertime");

const formatLocalTime = (value, timezone = DEFAULT_TIMEZONE) =>
  new Date(value).toLocaleTimeString("en-IN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
    timeZone: timezone || DEFAULT_TIMEZONE,
  });

// A configured late-coming rule is the company's source of truth for grace.
// Fall back to the shift value for older organizations with no rule yet.
const getLateGraceMinutes = async (organizationId, fallback = 10) => {
  if (!prisma.lateComingLopRule?.findFirst) return fallback;
  try {
    const rule = await prisma.lateComingLopRule.findFirst({
      where: { organizationId, isActive: true },
      orderBy: [{ lateDays: "asc" }, { createdAt: "asc" }],
      select: { graceMinutes: true },
    });
    return rule && Number.isInteger(Number(rule.graceMinutes)) ? Number(rule.graceMinutes) : fallback;
  } catch (error) {
    if (error?.code === "P2021" || error?.code === "P2022") return fallback;
    throw error;
  }
};

// An approved, timed permission can move the effective start of the day.
// Permission is not a late mark: only time after the approved end is late.
const getApprovedPermissionForDate = (organizationId, employeeId, date) => {
  // Some older deployments/tests do not expose the additive permission model.
  if (!prisma.permissionRequest?.findFirst) return Promise.resolve(null);
  return prisma.permissionRequest.findFirst({
    where: { organizationId, employeeId, date, status: "APPROVED" },
    select: { id: true, startTime: true, endTime: true, hours: true },
  });
};

const calculateLateMinutesWithPermission = ({ shift, graceMinutes, checkInTime, permission, timeZone }) => {
  const normalLate = calculateLateMinutes(shift.startTime, graceMinutes, checkInTime, timeZone);
  if (!permission?.startTime || !permission?.endTime) return normalLate;

  const permissionStart = parseTimeToMinutes(permission.startTime, timeZone);
  const permissionEnd = parseTimeToMinutes(permission.endTime, timeZone);
  const actual = parseTimeToMinutes(checkInTime, timeZone);

  // Evening permission must not waive a morning late mark. A permission can
  // affect lateness only once the punch has reached its own start time.
  if (actual < permissionStart) return normalLate;
  if (actual <= permissionEnd) return 0;
  return Math.max(0, actual - permissionEnd);
};

// Flexibility can be granted to the whole shift or to one employee assigned to
// a normal shift. Keep both sources in one place so all punch flows agree.
const isFlexiblePunching = (employee, shift) => Boolean(employee?.flexiblePunching || shift?.flexiblePunching);

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Normalizes a date to UTC midnight for unique daily attendance indexing.
 *
 * Kept for callers that already hold a date-only value. Anything deriving a
 * calendar date from a punch *instant* must use getOrgDateOnly instead, so the
 * bucket matches the tenant's local day rather than the server's UTC day.
 */
const getTodayDateOnly = (date = new Date()) => {
  const d = new Date(date);
  d.setUTCHours(0, 0, 0, 0);
  return d;
};

const timezoneCache = new Map();

/**
 * The branch's name, but only when the punch really was inside it. Without GPS on either side we cannot
 * tell, so the branch name is kept as before rather than showing no place at all.
 */
const branchNameIfInside = (branch, latitude, longitude) => {
  if (!branch?.name) return undefined;
  if (latitude == null || longitude == null || !hasCoordinatePair(branch)) return branch.name;
  try {
    const check = verifyGeofence({ latitude, longitude }, { latitude: branch.latitude, longitude: branch.longitude, radiusMeters: branch.radiusMeters });
    return check.isInside || check.bypassed ? branch.name : undefined;
  } catch {
    return branch.name;
  }
};

/**
 * Where someone punched is for admins and HR only. Everyone else gets their record without the place
 * names, coordinates and per-event GPS.
 */
const withoutPunchLocation = (record) => {
  if (!record) return record;
  const {
    checkInLocation, checkOutLocation, checkInLatitude, checkInLongitude, checkOutLatitude, checkOutLongitude,
    ...rest
  } = record;
  if (Array.isArray(rest.events)) {
    rest.events = rest.events.map(({ latitude, longitude, accuracy, ...event }) => event);
  }
  return rest;
};

// Attendance tables also render employee avatars. Normalize private S3 avatar
// keys into the authenticated media route before returning any attendance
// response, otherwise those rows silently fall back to initials.
const presentAttendanceEmployeeImage = (record) => {
  if (!record?.employee) return record;
  return { ...record, employee: presentEmployeeImage(record.employee) };
};

/** Namespaces device/offline ids so two employees can reuse the same local key. */
const durableClientEventId = (organizationId, userId, clientEventId) => {
  if (!clientEventId) return null;
  return `${organizationId}:${userId || "anon"}:${String(clientEventId)}`;
};

/** Resolves (and briefly caches) a tenant's IANA timezone. */
const getOrgTimezone = async (organizationId) => {
  if (timezoneCache.has(organizationId)) return timezoneCache.get(organizationId);

  let timezone = DEFAULT_TIMEZONE;
  try {
    const org = await prisma.organization.findUnique({
      where: { id: organizationId },
      select: { timezone: true },
    });
    timezone = org?.timezone || DEFAULT_TIMEZONE;
  } catch {
    // Column may not exist yet on an un-migrated database — fall back to UTC.
    timezone = DEFAULT_TIMEZONE;
  }

  timezoneCache.set(organizationId, timezone);
  setTimeout(() => timezoneCache.delete(organizationId), 5 * 60 * 1000).unref?.();
  return timezone;
};

/** The attendance date bucket for an instant, in the tenant's local calendar. */
const getOrgDateOnly = async (organizationId, date = new Date()) => {
  const timezone = await getOrgTimezone(organizationId);
  return getLocalDateOnly(date, timezone);
};

/**
 * Finds the attendance record an in-progress action (break, checkout) belongs to.
 *
 * Normally that is today's row. For overnight shifts and employees/shifts with
 * any-time punching, an open session may sit on the previous calendar day.
 */
const findOpenAttendance = async (employeeId, organizationId, at = new Date(), include = {}) => {
  const timezone = await getOrgTimezone(organizationId);
  const today = getLocalDateOnly(at, timezone);

  const todayRecord = await prisma.attendance.findUnique({
    where: { employeeId_date: { employeeId, date: today } },
    include,
  });

  if (todayRecord?.checkIn) return todayRecord;

  const carriedOver = await prisma.attendance.findFirst({
    where: {
      employeeId,
      organizationId,
      checkIn: { not: null },
      checkOut: null,
      date: { lt: today, gte: new Date(today.getTime() - 2 * 24 * 60 * 60 * 1000) },
    },
    include: {
      ...include,
      shift: true,
      employee: { select: { flexiblePunching: true } },
    },
    orderBy: { date: "desc" },
  });

  const allowsAnyTimeCarryOver = Boolean(
    carriedOver?.employee?.flexiblePunching || carriedOver?.shift?.flexiblePunching
  );
  if (carriedOver && (isOvernightShift(carriedOver.shift) || allowsAnyTimeCarryOver)) {
    const elapsedHours = (at.getTime() - new Date(carriedOver.checkIn).getTime()) / 3_600_000;
    if (elapsedHours > 0 && elapsedHours <= 20) return carriedOver;
  }

  return todayRecord;
};

/**
 * Fetches org attendance policy, falling back to safe defaults if none configured.
 */
const { policySelect } = require("../utils/prismaSelects");

const getPolicy = async (organizationId) => {
  let policy;
  try {
    policy = await prisma.attendancePolicy.findUnique({ where: { organizationId }, select: policySelect });
  } catch (error) {
    // Keep attendance, dashboard and leave eligibility usable while an older
    // production database is waiting for the additive shoot-policy migration.
    if (error?.code !== "P2022") throw error;
    policy = await prisma.attendancePolicy.findUnique({
      where: { organizationId },
      select: {
        workingDaysPerMonth: true,
        halfDayThresholdMinutes: true,
        maxLatesBeforeDeduction: true,
        lateDeductionPercent: true,
        allowWfh: true,
        requireOtApproval: true,
        geofenceStrict: true,
      },
    });
  }
  return {
    workingDaysPerMonth: policy?.workingDaysPerMonth ?? 26,
    halfDayThresholdMinutes: policy?.halfDayThresholdMinutes ?? 240,
    maxLatesBeforeDeduction: policy?.maxLatesBeforeDeduction ?? 3,
    lateDeductionPercent: policy ? Number(policy.lateDeductionPercent) : 0.25,
    allowWfh: policy?.allowWfh ?? true,
    requireOtApproval: policy?.requireOtApproval ?? false,
    // Open location: punches are allowed from anywhere unless an admin turns strict geofence on.
    geofenceStrict: policy?.geofenceStrict ?? false,
    requireTrustedDevice: policy?.requireTrustedDevice ?? false,
  };
};

const ADMIN_ROLES = ["SUPER_ADMIN", "COMPANY_ADMIN", "DEPARTMENT_MANAGER", "TEAM_LEADER", "MANAGER", "HR"];
const NON_ATTENDANCE_ROLES = ["SUPER_ADMIN", "COMPANY_ADMIN"];
const workforceUserFilter = { role: { notIn: NON_ATTENDANCE_ROLES } };

/**
 * Finds the employee a request acts on.
 *
 * An explicit employeeId is only honoured for privileged roles. Previously any
 * authenticated user could pass a colleague's id and punch in as them, because
 * the lookup only checked that the employee was in the same organization.
 */
const resolveEmployee = async (userId, employeeId, organizationId, actorRole = null) => {
  const canActForOthers = actorRole === null || ADMIN_ROLES.includes(actorRole);

  let employee;
  if (employeeId && canActForOthers) {
    employee = await prisma.employee.findFirst({
      where: { id: employeeId, organizationId },
      include: { branch: true, shift: true, user: true },
    });
  } else if (userId) {
    employee = await prisma.employee.findFirst({
      where: { userId, organizationId },
      include: { branch: true, shift: true, user: true },
    });

    // An employee who supplied someone else's id gets a clear refusal rather
    // than silently acting on their own record.
    if (employee && employeeId && employeeId !== employee.id && !canActForOthers) {
      const error = new Error("You are not allowed to record attendance for another employee");
      error.statusCode = 403;
      throw error;
    }
  }

  if (!employee) {
    const error = new Error("Active employee profile not found for this user");
    error.statusCode = 404;
    throw error;
  }

  return employee;
};

/**
 * Resolves the effective shift for an employee on a specific date.
 * Checks ShiftOverride first, then employee.shift, then org default.
 */
const resolveShift = async (employee, organizationId, date) => {
  const dateKey = typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date)
    ? date
    : (await getOrgDateOnly(organizationId, date)).toISOString().slice(0, 10);
  const dateOnly = new Date(`${dateKey}T00:00:00.000Z`);

  // 1. Check per-day shift override
  const override = await prisma.shiftOverride.findUnique({
    where: { employeeId_date: { employeeId: employee.id, date: dateOnly } },
    include: { shift: true },
  });
  if (override?.shift) return override.shift;

  // 2. Employee's assigned shift
  if (employee.shift) return employee.shift;

  // 3. Org default (oldest shift)
  const fallback = await prisma.shift.findFirst({
    where: { organizationId },
    orderBy: { createdAt: "asc" },
  });
  return fallback;
};

/**
 * Parses Shift.workingDays string ("1,2,3,4,5") into a Set of JS day-of-week numbers.
 * JS: 0=Sun, 1=Mon, 2=Tue, 3=Wed, 4=Thu, 5=Fri, 6=Sat
 * Schema: 1=Mon, 2=Tue, 3=Wed, 4=Thu, 5=Fri, 6=Sat, 0=Sun (same convention)
 */
const isWorkingDay = (shift, date, timezone = DEFAULT_TIMEZONE) => {
  if (!shift?.workingDays) return true; // No shift = assume always working
  const schemaDay = typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date)
    ? new Date(`${date}T00:00:00.000Z`).getUTCDay()
    : getLocalDayOfWeek(date, timezone);
  const workingSet = new Set(shift.workingDays.split(",").map((d) => parseInt(d.trim())));
  return workingSet.has(schemaDay);
};

// ─────────────────────────────────────────────────────────────────────────────
// Clock-In (GPS / Geofence)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Standard punch-in with GPS geofence enforcement.
 * Now:
 *   - Uses resolveShift() to support ShiftOverride
 *   - Detects WEEK_OFF and auto-creates week-off record
 *   - Logs geofence bypass audit on AttendanceEvent
 */
const assertTrustedDevice = async (employee, organizationId, policy, deviceId) => {
  if (policy?.deviceConflictAutoBlock && !policy?.allowSharedKioskDevice && deviceId) {
    const conflicting = await prisma.employeeDevice.findFirst({
      where: { organizationId, deviceId: String(deviceId), employeeId: { not: employee.id } },
      select: { id: true },
    });
    if (conflicting) {
      const error = new Error("This device is already registered to another employee. Ask HR to verify it before punching.");
      error.statusCode = 403;
      error.code = "DUPLICATE_DEVICE_BLOCKED";
      throw error;
    }
  }
  if (!policy?.requireTrustedDevice) return;
  if (!deviceId) {
    const error = new Error("This organization requires a trusted device. Register this phone first.");
    error.statusCode = 403;
    throw error;
  }
  const device = await prisma.employeeDevice.findFirst({
    where: { employeeId: employee.id, organizationId, deviceId: String(deviceId), isTrusted: true },
  });
  if (!device) {
    const error = new Error("This device is not trusted. Ask an admin to approve it.");
    error.statusCode = 403;
    throw error;
  }
  await prisma.employeeDevice.update({ where: { id: device.id }, data: { lastUsedAt: new Date() } });
};

/** True when an admin is recording a punch for another person, not for themselves. */
const isOnBehalf = (employee, userId) => Boolean(userId && employee?.userId && employee.userId !== userId);

const assertPersonalLeaveDoesNotBlockAdmin = ({ approvedLeave, employee, userId, actorRole }) => {
  if (!approvedLeave || approvedLeave.halfDayPeriod || (isOnBehalf(employee, userId) && ADMIN_ROLES.includes(actorRole))) return;
  const leaveName = approvedLeave.leaveType?.name || "approved leave";
  const error = new Error(`Punch-in is disabled today because your ${leaveName} was approved. If you need to work, ask HR or an admin to cancel the leave first.`);
  error.statusCode = 403;
  error.code = "APPROVED_LEAVE_BLOCKED";
  error.leave = { title: leaveName };
  throw error;
};

/**
 * A half-day leave is the half of the employee's assigned company shift. The
 * midpoint is calculated from the configured shift clock, so 09:00-18:00
 * opens the afternoon punch at 13:30 and closes an afternoon leave checkout
 * at 13:30. Administrators recording attendance for someone else are not
 * constrained by this self-service window.
 */
const assertHalfDayPunchWindow = ({ approvedLeave, shift, at, timezone, action, employee, userId, actorRole }) => {
  if (!approvedLeave?.halfDayPeriod || (isOnBehalf(employee, userId) && ADMIN_ROLES.includes(actorRole))) return;
  const start = parseTimeToMinutes(shift?.startTime);
  const end = parseTimeToMinutes(shift?.endTime);
  if (start === null || end === null || start === end) return;

  const endOnTimeline = end <= start ? end + 1440 : end;
  const midpoint = (start + (endOnTimeline - start) / 2) % 1440;
  const current = getLocalMinutesOfDay(at, timezone);
  const afterMidpoint = start <= end ? current >= midpoint : current >= start || current < midpoint;
  const beforeMidpoint = start <= end ? current <= midpoint : current >= start || current <= midpoint;
  const allowed = approvedLeave.halfDayPeriod === "MORNING" ? action === "CHECK_IN" ? afterMidpoint : true : action === "CHECK_OUT" ? beforeMidpoint : current <= midpoint;
  if (allowed) return;

  const boundary = `${String(Math.floor(midpoint / 60)).padStart(2, "0")}:${String(Math.round(midpoint % 60)).padStart(2, "0")}`;
  const error = new Error(
    approvedLeave.halfDayPeriod === "MORNING"
      ? `Morning half-day leave is active. You can punch in from ${boundary}, after the first half of your company hours.`
      : `Afternoon half-day leave is active. You must complete your punch before ${boundary}, the end of the first half of your company hours.`
  );
  error.statusCode = 403;
  error.code = "HALF_DAY_PUNCH_WINDOW";
  error.leave = { period: approvedLeave.halfDayPeriod, boundary };
  throw error;
};

const isPastHalfDayBoundary = (shift, at, timezone) => {
  const start = parseTimeToMinutes(shift?.startTime);
  const end = parseTimeToMinutes(shift?.endTime);
  if (start === null || end === null || start === end) return false;
  const endOnTimeline = end <= start ? end + 1440 : end;
  const midpoint = (start + (endOnTimeline - start) / 2) % 1440;
  const current = getLocalMinutesOfDay(at, timezone);
  return start <= end ? current >= midpoint : current >= start || current < midpoint;
};

// Two approved half-day requests on the same date cover the whole day. A
// single half-day remains punchable during its complementary half-shift.
const resolveApprovedLeave = (approvedLeaves = []) => {
  const fullDay = approvedLeaves.find((leave) => !leave.halfDayPeriod);
  if (fullDay) return fullDay;
  const periods = new Set(approvedLeaves.map((leave) => leave.halfDayPeriod).filter(Boolean));
  if (periods.has("MORNING") && periods.has("AFTERNOON")) {
    return { ...approvedLeaves[0], halfDayPeriod: null };
  }
  return approvedLeaves[0] || null;
};

// Keep attendance compatible with lightweight integrations that expose only
// findFirst while production Prisma uses findMany for complementary halves.
const findApprovedLeaveRows = async (config) => {
  if (typeof prisma.leaveRequest.findMany === "function") {
    return prisma.leaveRequest.findMany(config);
  }
  const { where, ...options } = config;
  const row = await prisma.leaveRequest.findFirst({ where, ...options });
  return row ? [row] : [];
};

/**
 * A punch is only saved with a captured GPS position, so the record always says where the person was.
 * Not required for an admin recording a punch for someone else, or for biometric / device punches, which have
 * no phone location.
 */
const assertLocationCaptured = ({ latitude, longitude, action, skip }) => {
  if (skip) return;
  const missing = (value) => value === undefined || value === null || value === "" || !Number.isFinite(Number(value));
  if (missing(latitude) || missing(longitude)) {
    const error = new Error(`Turn on location (GPS) to punch ${action}. We need to capture where you are before your punch can be saved.`);
    error.statusCode = 403;
    error.code = "LOCATION_REQUIRED";
    throw error;
  }
};

// Breaks and lunch follow the same office boundary as an office check-in.
// Away-from-office sessions (WFH, travel, client visit and shoot) are exempt.
const assertPauseGeofence = async ({ organizationId, employee, attendance, latitude, longitude, accuracy, label, userId, actorRole }) => {
  const isAdminOnBehalf = isOnBehalf(employee, userId) && ADMIN_ROLES.includes(actorRole);
  const isAwaySession = attendance?.status === "WORK_FROM_HOME" || /^(WORK_FROM_HOME|CLIENT_VISIT|TRAVEL|SHOOT):/i.test(String(attendance?.wfhNote || ""));
  const isAnyTimeShift = Boolean(employee?.flexiblePunching || attendance?.shift?.flexiblePunching);
  if (isAdminOnBehalf || isAwaySession || isAnyTimeShift) {
    return {
      isBypassed: true,
      bypassReason: isAwaySession ? "AWAY_SESSION" : isAnyTimeShift ? "ANY_TIME_SHIFT" : "ADMIN",
    };
  }
  assertLocationCaptured({ latitude, longitude, action: `take ${label.toLowerCase()}`, skip: false });
  const branches = await prisma.branch.findMany({ where: { organizationId } });
  const branchesWithCoords = branches.filter(hasCoordinatePair);
  if (!branchesWithCoords.length) return { isBypassed: true, bypassReason: "NO_BRANCH_GPS_CONFIGURED" };
  const rejection = officeOnlyRejection({ latitude, longitude, accuracy, branches: branchesWithCoords });
  if (rejection) {
    const error = new Error(rejection.code === "LOCATION_IMPRECISE" ? rejection.message : `You're outside the office geofence. ${label} can only be started or ended within ${rejection.details.allowedRadiusMeters} m of ${rejection.details.branchName || "your office"}.`);
    error.statusCode = 403;
    error.code = rejection.code;
    error.details = rejection.details;
    throw error;
  }
  return { isBypassed: false, bypassReason: null };
};

// Employees may punch in at any time before the assigned shift ends. Once the
// end time passes, only people who already punched in may punch out.
const isShiftPastPunchInCutoff = (shift, at, timezone) => {
  const start = parseTimeToMinutes(shift?.startTime);
  const end = parseTimeToMinutes(shift?.endTime);
  if (start === null || end === null) return false;
  const current = getLocalMinutesOfDay(at, timezone);
  if (end <= start) return current > end && current < start;
  return current >= end;
};

const shiftPunchCutoffMessage = (shift) =>
  `Your ${shift?.name || "shift"} ended at ${shift?.endTime}. Punching in is closed for today.`;

const checkIn = async ({ userId, employeeId, organizationId, latitude, longitude, accuracy, timestamp, workMode = "OFFICE", note, actorRole = null, deviceId = null, skipGeofence = false, source = "WEB", punchMethod = null, clientEventId = null, locationLabel = null }) => {
  const employee = await resolveEmployee(userId, employeeId, organizationId, actorRole);
  const checkInTime = assertPunchTimestamp(timestamp, { actorRole, source });
  const timezone = await getOrgTimezone(organizationId);
  const today = getLocalDateOnly(checkInTime, timezone);
  const policy = await getPolicy(organizationId);
  if (workMode === "WORK_FROM_HOME" && !policy.allowWfh) {
    const error = new Error("Work From Home punch-in is not enabled for this organization.");
    error.statusCode = 403;
    throw error;
  }

  assertLocationCaptured({ latitude, longitude, action: "in", skip: skipGeofence || source === "BIOMETRIC" || (isOnBehalf(employee, userId) && ADMIN_ROLES.includes(actorRole)) });

  let punchNote = note;
  let approvedShoot = null;

  if (workMode === "SHOOT") {
    approvedShoot = await shootRequestService.getApprovedForDate(employee.id, organizationId, today);
    if (!approvedShoot) {
      const weeklyOffShootRequest = await prisma.dayOffWorkRequest.findFirst({
        where: { employeeId: employee.id, organizationId, date: today, dayKind: "WEEK_OFF", reasonType: "SHOOT", approvalAfterWork: true, status: "PENDING" },
        select: { id: true },
      });
      if (!weeklyOffShootRequest) {
        const error = new Error("An approved Shoot Request is required for this date before punching in.");
        error.statusCode = 403;
        error.code = "SHOOT_APPROVAL_REQUIRED";
        throw error;
      }
      punchNote = String(note || "").trim() || "Weekly-off shoot";
    } else {
      // Shoot approval is date-based; no start/end time restriction applies.
      punchNote = String(note || "").trim() || `${approvedShoot.shootName} @ ${approvedShoot.location}`;
    }
  }
  await assertTrustedDevice(employee, organizationId, policy, deviceId);
  void deviceService.recordDailyUse({ userId, organizationId, employee, deviceId, timestamp: checkInTime }).catch((error) => {
    console.warn("[DeviceAudit] Could not record punch device usage:", error.message);
  });


  // ── Week-Off / Holiday / Leave Detection ──────────────────────────────────
  const shift = await resolveShift(employee, organizationId, checkInTime);
  const flexiblePunching = isFlexiblePunching(employee, shift);
  const isOffDay = shift ? !isWorkingDay(shift, checkInTime, timezone) : false;

  const [holidayRow, approvedLeaveRows, companyLeave, approvedPermission] = await Promise.all([
    prisma.holiday.findFirst({
      where: {
        organizationId,
        date: today,
        isOptional: false,
        OR: [{ branchId: null }, ...(employee.branchId ? [{ branchId: employee.branchId }] : [])],
      },
    }),
    findApprovedLeaveRows({
      where: {
        employeeId: employee.id,
        status: "APPROVED",
        startDate: { lte: today },
        endDate: { gte: today },
      },
      include: { leaveType: { select: { name: true } } },
    }),
    prisma.companyLeave.findFirst({
      where: {
        organizationId,
        startDate: { lte: today },
        endDate: { gte: today },
        OR: [{ branchId: null }, ...(employee.branchId ? [{ branchId: employee.branchId }] : [])],
      },
      select: { title: true, reason: true, isPaid: true },
    }),
    getApprovedPermissionForDate(organizationId, employee.id, today),
  ]);
  const approvedLeave = resolveApprovedLeave(approvedLeaveRows);
  // Company leave (for example Diwali) is a day off for everyone it covers, like a holiday.
  const holiday = holidayRow || (companyLeave ? { name: companyLeave.title } : null);

  const isHoliday = Boolean(holiday);
  const isOnLeave = Boolean(approvedLeave);
  const isFullDayLeave = isOnLeave && !approvedLeave.halfDayPeriod;
  const isOvertimeShift = isOffDay || isHoliday || isFullDayLeave;

  assertPersonalLeaveDoesNotBlockAdmin({ approvedLeave, employee, userId, actorRole });
  assertHalfDayPunchWindow({ approvedLeave, shift, at: checkInTime, timezone, action: "CHECK_IN", employee, userId, actorRole });

  // Weekly off, holiday and company leave are closed for punching unless HR or an admin approved work today.
  await assertDayOffWorkApproved({
    employee,
    organizationId,
    today,
    at: checkInTime,
    timezone,
    actorRole,
    onBehalf: isOnBehalf(employee, userId),
    source,
    approvedShoot,
    dayOff: companyLeave
      ? { kind: "COMPANY_LEAVE", title: companyLeave.title }
      : holidayRow
        ? { kind: "HOLIDAY", title: holidayRow.name }
        : isOffDay
          ? { kind: "WEEK_OFF", title: weekdayName(checkInTime, timezone) }
          : null,
  });

  if (
    shift &&
    !flexiblePunching &&
    workMode !== "SHOOT" &&
    !isOnBehalf(employee, userId) &&
    source !== "BIOMETRIC" &&
    isShiftPastPunchInCutoff(shift, checkInTime, timezone)
  ) {
    const error = new Error(shiftPunchCutoffMessage(shift));
    error.statusCode = 409;
    error.code = "SHIFT_PUNCH_IN_CLOSED";
    throw error;
  }

  // ── Geofence Check ──────────────────────────────────────────────────────────
  let matchedBranch = employee.branch;
  let geofenceResult = null;
  let isBypassed = false;
  let bypassReason = null;

  if (workMode === "OFFICE" && !employee.branch) {
    const error = new Error("Your work location is not assigned. Ask HR to assign your branch before punching in at the office.");
    error.statusCode = 403;
    error.code = "EMPLOYEE_BRANCH_REQUIRED";
    throw error;
  }

  if (skipGeofence) {
    isBypassed = true;
    bypassReason = source === "BIOMETRIC" ? "BIOMETRIC_DEVICE" : "DEVICE";
    geofenceResult = { isInside: true, distanceMeters: 0, allowedRadiusMeters: 0, bypassed: true };
  } else if (hasCoordinatePair(matchedBranch)) {
    try {
      geofenceResult = verifyGeofence(
        { latitude, longitude },
        { latitude: matchedBranch.latitude, longitude: matchedBranch.longitude, radiusMeters: matchedBranch.radiusMeters }
      );
      if (geofenceResult.bypassed) {
        isBypassed = true;
        bypassReason = "NO_BRANCH_GPS";
      }
    } catch (err) {
      geofenceResult = { isInside: false, distanceMeters: null, allowedRadiusMeters: matchedBranch.radiusMeters || 200, error: err.message };
    }
  }

  // Office punches are checked only against the employee's assigned branch.
  // Employees cannot roam to another company branch by presenting its GPS location.
  const branchesWithCoords = employee.branch && hasCoordinatePair(employee.branch)
    ? [employee.branch]
    : [];

  // If the employee's assigned branch has no GPS coordinates, keep the existing
  // non-strict fallback while strict geofencing is rejected below.
  if (!hasCoordinatePair(matchedBranch) && branchesWithCoords.length === 0) {
    isBypassed = true;
    bypassReason = "NO_BRANCH_GPS_CONFIGURED";
    geofenceResult = {
      isInside: true,
      distanceMeters: 0,
      allowedRadiusMeters: 200,
      bypassed: true,
    };
  }

  // "Office only" (policy.geofenceStrict): an office-mode punch must come from
  // inside a branch radius. Previously a punch without coordinates slipped
  // through as a bypass, so denying location permission defeated the rule.
  const isSpecialWorkMode = SPECIAL_WORK_MODES.includes(workMode);
  const isAnyTimeShift = flexiblePunching;
  const officeModeRequiresGeofence = workMode === "OFFICE" && branchesWithCoords.length > 0;
  if (
    workMode === "OFFICE" &&
    !skipGeofence &&
    !isSpecialWorkMode &&
    policy.geofenceStrict &&
    branchesWithCoords.length === 0
  ) {
    const error = new Error("Your assigned branch does not have a geofence configured. Ask HR to update its location before punching in.");
    error.statusCode = 403;
    error.code = "ASSIGNED_BRANCH_GEOFENCE_REQUIRED";
    throw error;
  }
  if ((policy.geofenceStrict || officeModeRequiresGeofence) && !skipGeofence && !isSpecialWorkMode) {
    const rejection = officeOnlyRejection({ latitude, longitude, accuracy, branches: branchesWithCoords, allowWfh: policy.allowWfh });
    if (rejection) {
      const error = new Error(rejection.message);
      error.statusCode = 403;
      error.code = rejection.code;
      error.details = rejection.details;
      throw error;
    }
  }

  if (!geofenceResult || (!geofenceResult.isInside && !geofenceResult.bypassed)) {
    isBypassed = true;
    bypassReason = policy.geofenceStrict ? (workMode || "GEOFENCE_FLEXIBLE") : "OPEN_LOCATION";
    if (!geofenceResult) {
      geofenceResult = {
        isInside: true,
        distanceMeters: 0,
        allowedRadiusMeters: 0,
        bypassed: true,
      };
    }
  }

  // ── Late Calculation ────────────────────────────────────────────────────────
  let lateMinutes = 0;
  let status = workMode === "WORK_FROM_HOME" ? "WORK_FROM_HOME" : "PRESENT";

  // If working on rest day/leave/holiday, late does not penalize the employee
  if (!isOvertimeShift && approvedLeave?.halfDayPeriod !== "MORNING" && shift && !flexiblePunching) {
    lateMinutes = calculateLateMinutesWithPermission({
      shift,
      graceMinutes: await getLateGraceMinutes(organizationId, shift.graceMinutes),
      checkInTime,
      permission: approvedPermission,
      timeZone: timezone,
    });
    if (lateMinutes > 0 && status !== "WORK_FROM_HOME") status = "LATE";
  }

  // ── Duplicate Check ─────────────────────────────────────────────────────────
  const existingAttendance = await prisma.attendance.findUnique({
    where: { employeeId_date: { employeeId: employee.id, date: today } },
    include: { events: true },
  });

  if (existingAttendance?.checkIn) {
    const timeStr = formatLocalTime(existingAttendance.checkIn, timezone);
    const error = new Error(`Already punched in for today at ${timeStr}`);
    error.statusCode = 400;
    error.attendance = existingAttendance;
    throw error;
  }

  // Do not start a second session on the next calendar day while a flexible
  // or overnight session is still open. The normal UI already shows the open
  // session as "Punch out", but this guard also protects direct/API callers.
  const carriedOpenAttendance = await findOpenAttendance(employee.id, organizationId, checkInTime, { shift: true });
  if (carriedOpenAttendance?.checkIn && !carriedOpenAttendance.checkOut && carriedOpenAttendance.date < today) {
    const elapsedHours = (checkInTime.getTime() - new Date(carriedOpenAttendance.checkIn).getTime()) / 3_600_000;
    const belongsToFlexibleSession = Boolean(employee.flexiblePunching || carriedOpenAttendance.shift?.flexiblePunching);
    if (
      (belongsToFlexibleSession || isOvernightShift(carriedOpenAttendance.shift)) &&
      elapsedHours > 0 &&
      elapsedHours <= 20
    ) {
      const timeStr = formatLocalTime(carriedOpenAttendance.checkIn, timezone);
      const error = new Error(`You are already punched in from ${timeStr}. Punch out that shift before punching in again.`);
      error.statusCode = 400;
      error.code = "OPEN_ATTENDANCE_EXISTS";
      error.attendance = carriedOpenAttendance;
      throw error;
    }
  }

  // Keep the selected work mode alongside the optional note. The attendance
  // table has one legacy wfhNote field, so a stable prefix prevents Travel and
  // Client Visit from being mistaken for Remote/WFH in downstream views.
  const cleanNote = workMode === "SHOOT" && approvedShoot
    ? `${approvedShoot.shootName} @ ${approvedShoot.location}${String(note || "").trim() ? ` · ${String(note).trim()}` : ""}`
    : String(note || punchNote || "").trim();
  const formattedNote = workMode === "OFFICE"
    ? (cleanNote || null)
    : `${workMode}: ${cleanNote}`.trim();
  const checkInLocation = await resolvePunchLocation({
    locationLabel,
    latitude,
    longitude,
    workMode,
    branchName: geofenceResult?.isInside ? matchedBranch?.name : undefined,
  });

  // ── Persist ─────────────────────────────────────────────────────────────────
  const attendance = await prisma.$transaction(async (tx) => {
    const record = await tx.attendance.upsert({
      where: { employeeId_date: { employeeId: employee.id, date: today } },
      update: {
        checkIn: checkInTime,
        checkInLatitude: latitude ? String(latitude) : null,
        checkInLongitude: longitude ? String(longitude) : null,
        checkInLocation,
        branchId: matchedBranch?.id || null,
        shiftId: shift?.id || null,
        status,
        lateMinutes,
        wfhNote: formattedNote,
        breakDeductionEnabledSnapshot: Boolean(policy.breakDeductionEnabled),
        lunchDeductionEnabledSnapshot: Boolean(policy.lunchDeductionEnabled),
      },
      create: {
        organizationId,
        employeeId: employee.id,
        branchId: matchedBranch?.id || null,
        shiftId: shift?.id || null,
        date: today,
        checkIn: checkInTime,
        checkInLatitude: latitude ? String(latitude) : null,
        checkInLongitude: longitude ? String(longitude) : null,
        checkInLocation,
        status,
        lateMinutes,
        wfhNote: formattedNote,
        breakDeductionEnabledSnapshot: Boolean(policy.breakDeductionEnabled),
        lunchDeductionEnabledSnapshot: Boolean(policy.lunchDeductionEnabled),
      },
    });

    // Planned OT can be approved before the employee punches in. Attach that
    // date-specific request when the real attendance row is created so the
    // punch screen, attendance history and OT session all share one record.
    if (typeof tx.overtimeRequest?.updateMany === "function") {
      await tx.overtimeRequest.updateMany({
        where: { organizationId, employeeId: employee.id, plannedDate: today, attendanceId: null },
        data: { attendanceId: record.id },
      });
    }

    const event = await tx.attendanceEvent.create({
      data: {
        attendanceId: record.id,
        type: "CHECK_IN",
        ...(punchMethod ? { method: punchMethod } : source ? { method: source } : {}),
        timestamp: checkInTime,
        latitude: latitude ? String(latitude) : null,
        longitude: longitude ? String(longitude) : null,
        accuracy: accuracy ? String(accuracy) : null,
        isBypassed,
        bypassReason: bypassReason || workMode || "FLEXIBLE_LOCATION",
        ...(durableClientEventId(organizationId, employee.userId || userId, clientEventId)
          ? { clientEventId: durableClientEventId(organizationId, employee.userId || userId, clientEventId) }
          : {}),
      },
    });

    return { ...record, event };
  });

  let checkInMessage = status === "LATE" ? `Punched in late by ${formatMinutes(lateMinutes)}` : "Punched in successfully on time";
  if (isOvertimeShift) {
    const reason = isOffDay ? "Weekend / Rest Day" : holiday ? `Holiday (${holiday.name})` : "Approved Leave Day";
    checkInMessage = `Punched in on ${reason} — all hours worked will be logged as Overtime (OT).`;
  }

  publishAttendanceUpdate({ organizationId, employeeId: employee.id, attendanceId: attendance.id, action: "CHECK_IN", status: attendance.status, date: attendance.date, checkIn: attendance.checkIn, checkOut: attendance.checkOut });
  return {
    success: true,
    message: checkInMessage,
    attendance,
    geofence: geofenceResult,
    geofenceBypassed: isBypassed,
    bypassReason,
    branch: matchedBranch ? { id: matchedBranch.id, name: matchedBranch.name, radiusMeters: matchedBranch.radiusMeters } : null,
    shift: shift ? { id: shift.id, name: shift.name, startTime: shift.startTime, graceMinutes: shift.graceMinutes } : null,
  };
};

// ─────────────────────────────────────────────────────────────────────────────
// WFH Punch-In (No geofence, sets WORK_FROM_HOME status)
// ─────────────────────────────────────────────────────────────────────────────

const wfhCheckIn = async ({ userId, employeeId, organizationId, timestamp, wfhNote, actorRole = null, deviceId = null }) => {
  const employee = await resolveEmployee(userId, employeeId, organizationId, actorRole);
  const checkInTime = assertPunchTimestamp(timestamp, { actorRole, source: "WEB" });
  const timezone = await getOrgTimezone(organizationId);
  const today = getLocalDateOnly(checkInTime, timezone);
  const policy = await getPolicy(organizationId);
  await assertTrustedDevice(employee, organizationId, policy, deviceId);
  void deviceService.recordDailyUse({ userId, organizationId, employee, deviceId, timestamp: checkInTime }).catch((error) => {
    console.warn("[DeviceAudit] Could not record WFH device usage:", error.message);
  });

  if (!policy.allowWfh) {
    const error = new Error("Work From Home punch-in is not enabled for this organization.");
    error.statusCode = 403;
    throw error;
  }

  // Regular employees must have an approved request for the day they are
  // punching in from home. Privileged users can record WFH attendance on
  // behalf of employees and are not blocked by the self-service gate.
  if (actorRole === "EMPLOYEE") {
    const approvedWorkFromHome = await prisma.workFromHomeRequest.findFirst({
      where: {
        organizationId,
        employeeId: employee.id,
        status: "APPROVED",
        startDate: { lte: today },
        endDate: { gte: today },
      },
      select: { id: true },
    });

    if (!approvedWorkFromHome) {
      const error = new Error("Submit a Work From Home request and wait for approval before checking in from home.");
      error.statusCode = 403;
      error.code = "WFH_APPROVAL_REQUIRED";
      throw error;
    }
  }

  const shift = await resolveShift(employee, organizationId, checkInTime);
  const flexiblePunching = isFlexiblePunching(employee, shift);
  const isOffDay = shift ? !isWorkingDay(shift, checkInTime, timezone) : false;

  const [holidayRow, approvedLeaveRows, companyLeave, approvedPermission] = await Promise.all([
    prisma.holiday.findFirst({
      where: {
        organizationId,
        date: today,
        isOptional: false,
        OR: [{ branchId: null }, ...(employee.branchId ? [{ branchId: employee.branchId }] : [])],
      },
    }),
    findApprovedLeaveRows({
      where: {
        employeeId: employee.id,
        status: "APPROVED",
        startDate: { lte: today },
        endDate: { gte: today },
      },
      include: { leaveType: { select: { name: true } } },
    }),
    prisma.companyLeave.findFirst({
      where: {
        organizationId,
        startDate: { lte: today },
        endDate: { gte: today },
        OR: [{ branchId: null }, ...(employee.branchId ? [{ branchId: employee.branchId }] : [])],
      },
      select: { title: true, reason: true, isPaid: true },
    }),
    getApprovedPermissionForDate(organizationId, employee.id, today),
  ]);
  const approvedLeave = resolveApprovedLeave(approvedLeaveRows);
  // Company leave (for example Diwali) is a day off for everyone it covers, like a holiday.
  const holiday = holidayRow || (companyLeave ? { name: companyLeave.title } : null);

  const isHoliday = Boolean(holiday);
  const isOnLeave = Boolean(approvedLeave);
  const isFullDayLeave = isOnLeave && !approvedLeave.halfDayPeriod;
  const isOvertimeShift = isOffDay || isHoliday || isFullDayLeave;

  assertPersonalLeaveDoesNotBlockAdmin({ approvedLeave, employee, userId, actorRole });
  assertHalfDayPunchWindow({ approvedLeave, shift, at: checkInTime, timezone, action: "CHECK_IN", employee, userId, actorRole });

  await assertDayOffWorkApproved({
    employee,
    organizationId,
    today,
    at: checkInTime,
    timezone,
    actorRole,
    onBehalf: isOnBehalf(employee, userId),
    source: "WEB",
    dayOff: companyLeave
      ? { kind: "COMPANY_LEAVE", title: companyLeave.title }
      : holidayRow
        ? { kind: "HOLIDAY", title: holidayRow.name }
        : isOffDay
          ? { kind: "WEEK_OFF", title: weekdayName(checkInTime, timezone) }
          : null,
  });

  // Duplicate check
  const existing = await prisma.attendance.findUnique({
    where: { employeeId_date: { employeeId: employee.id, date: today } },
  });
  if (existing?.checkIn) {
    const error = new Error("Already punched in for today.");
    error.statusCode = 400;
    throw error;
  }

  let lateMinutes = 0;
  if (!isOvertimeShift && approvedLeave?.halfDayPeriod !== "MORNING" && shift && !flexiblePunching) {
    lateMinutes = calculateLateMinutesWithPermission({
      shift,
      graceMinutes: await getLateGraceMinutes(organizationId, shift.graceMinutes),
      checkInTime,
      permission: approvedPermission,
      timeZone: timezone,
    });
  }

  const checkInLocation = await resolvePunchLocation({
    locationLabel: wfhNote,
    workMode: "WORK_FROM_HOME",
    branchName: employee.branch?.name,
  });

  const attendance = await prisma.$transaction(async (tx) => {
    const record = await tx.attendance.upsert({
      where: { employeeId_date: { employeeId: employee.id, date: today } },
      update: {
        checkIn: checkInTime,
        shiftId: shift?.id || null,
        status: "WORK_FROM_HOME",
        lateMinutes,
        wfhNote: wfhNote || null,
        checkInLocation,
        breakDeductionEnabledSnapshot: Boolean(policy.breakDeductionEnabled),
        lunchDeductionEnabledSnapshot: Boolean(policy.lunchDeductionEnabled),
      },
      create: {
        organizationId,
        employeeId: employee.id,
        shiftId: shift?.id || null,
        date: today,
        checkIn: checkInTime,
        status: "WORK_FROM_HOME",
        lateMinutes,
        wfhNote: wfhNote || null,
        checkInLocation,
        breakDeductionEnabledSnapshot: Boolean(policy.breakDeductionEnabled),
        lunchDeductionEnabledSnapshot: Boolean(policy.lunchDeductionEnabled),
      },
    });

    await tx.attendanceEvent.create({
      data: {
        attendanceId: record.id,
        type: "CHECK_IN",
        timestamp: checkInTime,
        isBypassed: true,
        bypassReason: "WFH",
      },
    });

    return record;
  });

  let wfhMessage = lateMinutes > 0 ? `WFH punch-in recorded. Late by ${formatMinutes(lateMinutes)}.` : "WFH punch-in recorded successfully.";
  if (isOvertimeShift) {
    const reason = isOffDay ? "Weekend / Rest Day" : holiday ? `Holiday (${holiday.name})` : "Approved Leave Day";
    wfhMessage = `WFH punch-in recorded on ${reason} — all hours worked will be logged as Overtime (OT).`;
  }

  return {
    success: true,
    message: wfhMessage,
    attendance,
    shift: shift ? { id: shift.id, name: shift.name, startTime: shift.startTime } : null,
  };
};

// ─────────────────────────────────────────────────────────────────────────────
// Clock-Out
// ─────────────────────────────────────────────────────────────────────────────


const checkOut = async ({ userId, employeeId, organizationId, latitude, longitude, accuracy, timestamp, workMode, note, actorRole = null, deviceId = null, skipGeofence = false, source = "WEB", punchMethod = null, clientEventId = null, locationLabel = null }) => {
  const employee = await resolveEmployee(userId, employeeId, organizationId, actorRole);
  const policy = await getPolicy(organizationId);
  assertLocationCaptured({ latitude, longitude, action: "out", skip: skipGeofence || source === "BIOMETRIC" || (isOnBehalf(employee, userId) && ADMIN_ROLES.includes(actorRole)) });
  await assertTrustedDevice(employee, organizationId, policy, deviceId);
  void deviceService.recordDailyUse({ userId, organizationId, employee, deviceId, timestamp: timestamp || new Date() }).catch((error) => {
    console.warn("[DeviceAudit] Could not record punch-out device usage:", error.message);
  });
  const checkOutTime = assertPunchTimestamp(timestamp, { actorRole, source: source || "WEB" });
  const timezone = await getOrgTimezone(organizationId);
  const today = getLocalDateOnly(checkOutTime, timezone);

  let attendance = await prisma.attendance.findUnique({
    where: { employeeId_date: { employeeId: employee.id, date: today } },
    include: {
      shift: true,
      events: { orderBy: { timestamp: "desc" } },
      overtimeRequests: {
        orderBy: { createdAt: "desc" },
        take: 5,
        select: { id: true, status: true, requestedMinutes: true, approvedMinutes: true, reviewNote: true, otCheckIn: true, otCheckOut: true, plannedStartTime: true, plannedEndTime: true, reason: true, createdAt: true },
      },
    },
  });

  // A night shift that starts before midnight belongs to the previous calendar
  // day. Without this, the 06:00 checkout of a 22:00 shift looks for today's
  // record, finds nothing, and the employee can never punch out.
  if (!attendance || !attendance.checkIn) {
    const openShift = await prisma.attendance.findFirst({
      where: {
        employeeId: employee.id,
        organizationId,
        checkIn: { not: null },
        checkOut: null,
        date: { lt: today, gte: new Date(today.getTime() - 2 * 24 * 60 * 60 * 1000) },
      },
      include: {
        shift: true,
        events: { orderBy: { timestamp: "desc" } },
        overtimeRequests: {
          orderBy: { createdAt: "desc" },
          take: 5,
          select: { id: true, status: true, requestedMinutes: true, approvedMinutes: true, reviewNote: true, otCheckIn: true, otCheckOut: true, plannedStartTime: true, plannedEndTime: true, reason: true, createdAt: true },
        },
      },
      orderBy: { date: "desc" },
    });

    // Adopt an open punch from the previous local date for both overnight and
    // flexible ("Any time") shifts. A flexible shift has no reliable wall-clock
    // end time, so the punch-in record is the source of truth for its attendance
    // date. Keep the elapsed-time guard so a forgotten punch is not silently
    // closed against a later day's checkout.
    if (openShift) {
      const elapsedHours =
        (checkOutTime.getTime() - new Date(openShift.checkIn).getTime()) / 3_600_000;
      const belongsToFlexibleShift = Boolean(employee.flexiblePunching || openShift.shift?.flexiblePunching);
      if (
        (openShift.workMode === "SHOOT" || isOvernightShift(openShift.shift) || belongsToFlexibleShift) &&
        elapsedHours > 0 &&
        elapsedHours <= 20
      ) {
        attendance = openShift;
      }
    }
  }

  if (!attendance || !attendance.checkIn) {
    const error = new Error("No punch-in record found for today. You must punch in before punching out.");
    error.statusCode = 400;
    throw error;
  }

  if (attendance.checkOut) {
    const timeStr = formatLocalTime(attendance.checkOut, timezone);
    const error = new Error(`Already punched out for today at ${timeStr}`);
    error.statusCode = 400;
    error.attendance = attendance;
    throw error;
  }

  // Metrics are evaluated against the shift's own day, not the checkout instant,
  // which for an overnight shift is already the following calendar date.
  const attendanceDate = attendance.date;

  // Resolve shift with override support
  let shift = attendance.shift || (await resolveShift(employee, organizationId, attendanceDate));
  const flexiblePunching = isFlexiblePunching(employee, shift);
  const isOffDay = shift ? !isWorkingDay(shift, attendanceDate, timezone) : false;

  const [holidayRow, approvedLeaveRows, companyLeave, approvedPermission] = await Promise.all([
    prisma.holiday.findFirst({
      where: {
        organizationId,
        date: attendanceDate,
        isOptional: false,
        OR: [{ branchId: null }, ...(employee.branchId ? [{ branchId: employee.branchId }] : [])],
      },
    }),
    findApprovedLeaveRows({
      where: {
        employeeId: employee.id,
        status: "APPROVED",
        startDate: { lte: attendanceDate },
        endDate: { gte: attendanceDate },
      },
    }),
    prisma.companyLeave.findFirst({
      where: {
        organizationId,
        startDate: { lte: attendanceDate },
        endDate: { gte: attendanceDate },
        OR: [{ branchId: null }, ...(employee.branchId ? [{ branchId: employee.branchId }] : [])],
      },
      select: { title: true, reason: true, isPaid: true },
    }),
    getApprovedPermissionForDate(organizationId, employee.id, attendanceDate),
  ]);
  const approvedLeave = resolveApprovedLeave(approvedLeaveRows);
  const holiday = holidayRow || (companyLeave ? { name: companyLeave.title } : null);

  const isFullDayLeave = Boolean(approvedLeave && !approvedLeave.halfDayPeriod);
  const isNonWorkingDay = isOffDay || Boolean(holiday) || isFullDayLeave;
  // Only look up a shoot exception when the date would otherwise be blocked.
  // The guard also keeps older test/mocked Prisma clients compatible.
  const approvedShoot = isNonWorkingDay && prisma.shootRequest
    ? await shootRequestService.getApprovedForDate(employee.id, organizationId, attendanceDate)
    : null;
  assertHalfDayPunchWindow({ approvedLeave, shift, at: checkOutTime, timezone, action: "CHECK_OUT", employee, userId, actorRole });
  await assertDayOffWorkApproved({
    employee,
    organizationId,
    today: attendanceDate,
    at: checkOutTime,
    timezone,
    actorRole,
    onBehalf: isOnBehalf(employee, userId),
    source,
    approvedShoot,
    dayOff: companyLeave
      ? { kind: "COMPANY_LEAVE", title: companyLeave.title }
      : holidayRow
        ? { kind: "HOLIDAY", title: holidayRow.name }
        : isOffDay
          ? { kind: "WEEK_OFF", title: weekdayName(attendanceDate, timezone) }
          : null,
  });

  // Auto-close either kind of pause at checkout and keep break/lunch totals separate.
  const activePauseStart = attendance.events?.[0];
  const activePauseType = pauseTypeStartedBy(activePauseStart);
  const autoClosedPauseDuration = activePauseType
    ? Math.max(0, Math.floor((checkOutTime.getTime() - new Date(activePauseStart.timestamp).getTime()) / 60000))
    : 0;
  const totalBreakMinutes = (attendance.breakMinutes || 0) + (activePauseType === "BREAK" ? autoClosedPauseDuration : 0);
  const totalLunchMinutes = (attendance.lunchMinutes || 0) + (activePauseType === "LUNCH" ? autoClosedPauseDuration : 0);
  const totalPausedMinutes = (attendance.pausedMinutes || 0) + (activePauseType === "PAUSE" ? autoClosedPauseDuration : 0);
  const totalPauseMinutes = totalBreakMinutes + totalLunchMinutes;
  const elapsedMinutes = Math.max(0, Math.floor((checkOutTime.getTime() - new Date(attendance.checkIn).getTime()) / 60000));
  const calculatedWorkingMinutes = Math.max(0, elapsedMinutes - totalPauseMinutes - totalPausedMinutes);
  let metrics;
  if (isNonWorkingDay) {
    // 100% of working time on a rest day / holiday / leave day is logged as Overtime (OT)
    metrics = {
      scheduledMinutes: 0,
      scheduledHours: "0.0",
      scheduledFormatted: "0m (Rest Day/Leave)",
      workingMinutes: calculatedWorkingMinutes,
      workingHours: (calculatedWorkingMinutes / 60).toFixed(1),
      workingFormatted: formatMinutes(calculatedWorkingMinutes),
      breakMinutes: totalBreakMinutes,
      breakFormatted: formatMinutes(totalBreakMinutes),
      lunchMinutes: totalLunchMinutes,
      lunchFormatted: formatMinutes(totalLunchMinutes),
      totalPauseMinutes,
      totalPauseFormatted: formatMinutes(totalPauseMinutes),
        lateMinutes: 0,
      lateFormatted: "0m",
      earlyMinutes: 0,
      earlyFormatted: "0m",
      overtimeMinutes: calculatedWorkingMinutes,
      overtimeHours: (calculatedWorkingMinutes / 60).toFixed(1),
      overtimeFormatted: formatMinutes(calculatedWorkingMinutes),
      status: attendance.status === "WORK_FROM_HOME" ? "WORK_FROM_HOME" : "PRESENT",
      isNonWorkingDay: true,
    };
  } else if (shift) {
    metrics = evaluateAttendanceAgainstShift({ ...shift, flexiblePunching, graceMinutes: await getLateGraceMinutes(organizationId, shift.graceMinutes) }, attendance.checkIn, checkOutTime, totalBreakMinutes, {
      timeZone: timezone,
      lunchMinutes: totalLunchMinutes,
      pausedMinutes: totalPausedMinutes,
      halfDayThresholdMinutes: policy.halfDayThresholdMinutes,
    });

  } else {
    metrics = {
      scheduledMinutes: 480,
      workingMinutes: calculatedWorkingMinutes,
      workingHours: (calculatedWorkingMinutes / 60).toFixed(1),
      workingFormatted: formatMinutes(calculatedWorkingMinutes),
      breakMinutes: totalBreakMinutes,
      breakFormatted: formatMinutes(totalBreakMinutes),
      lunchMinutes: totalLunchMinutes,
      lunchFormatted: formatMinutes(totalLunchMinutes),
      totalPauseMinutes,
      totalPauseFormatted: formatMinutes(totalPauseMinutes),
        lateMinutes: attendance.lateMinutes || 0,
      lateFormatted: formatMinutes(attendance.lateMinutes || 0),
      earlyMinutes: 0,
      earlyFormatted: "0m",
      overtimeMinutes: Math.max(0, calculatedWorkingMinutes - 480),
      overtimeHours: (Math.max(0, calculatedWorkingMinutes - 480) / 60).toFixed(1),
      overtimeFormatted: formatMinutes(Math.max(0, calculatedWorkingMinutes - 480)),
      status: attendance.status,
    };
  }

  // Half-day leave is an approved schedule adjustment, not a late arrival or
  // early departure. Keep the attendance record clean for dashboards and
  // payroll; the leave request itself supplies the paid/unpaid half-day.
  if (approvedLeave?.halfDayPeriod) {
    metrics.lateMinutes = 0;
    metrics.originalLateMinutes = 0;
    metrics.lateFormatted = formatMinutes(0);
    if (metrics.status === "LATE") metrics.status = "PRESENT";
    if (approvedLeave.halfDayPeriod === "AFTERNOON") {
      metrics.earlyMinutes = 0;
      metrics.earlyFormatted = formatMinutes(0);
    }
  }

  // The shift calculator sees the raw punch-in time. Re-apply the approved
  // permission window so only time after permission ends is treated as late.
  if (!isNonWorkingDay && shift && !flexiblePunching && !approvedLeave?.halfDayPeriod) {
    metrics.lateMinutes = calculateLateMinutesWithPermission({
      shift,
      graceMinutes: await getLateGraceMinutes(organizationId, shift.graceMinutes),
      checkInTime: attendance.checkIn,
      permission: approvedPermission,
      timeZone: timezone,
    });
    metrics.lateFormatted = formatMinutes(metrics.lateMinutes);
    if (metrics.lateMinutes === 0 && metrics.status === "LATE") metrics.status = "PRESENT";
    if (metrics.lateMinutes > 0 && metrics.status === "PRESENT") metrics.status = "LATE";
  }

  // An approved permission that contains the checkout time also waives the
  // early-departure mark (for example, 4:00–5:00 PM permission on a 6:00 PM
  // shift). The permission itself remains available for payroll accounting.
  if (!isNonWorkingDay && shift && !flexiblePunching && approvedPermission?.startTime && approvedPermission?.endTime) {
    const permissionStart = parseTimeToMinutes(approvedPermission.startTime, timezone);
    const permissionEnd = parseTimeToMinutes(approvedPermission.endTime, timezone);
    const actualCheckout = parseTimeToMinutes(checkOutTime, timezone);
    if (actualCheckout >= permissionStart && actualCheckout <= permissionEnd && metrics.earlyMinutes > 0) {
      metrics.earlyMinutes = 0;
      metrics.earlyFormatted = formatMinutes(0);
    }
  }

  // Shoot overtime is approved through Shoot Settlement, so retain the raw
  // value for that flow. Other overtime sources still use the normal approval
  // gate and are not paid until approved.
  const isShootAttendance = attendance.wfhNote?.startsWith("SHOOT:") || workMode === "SHOOT";

  // Regular post-shift time is not OT by itself. Employees must request OT in
  // advance, receive approval, and then use the separate OT session controls.
  // A late regular punch-out therefore never creates payable OT.
  if (!metrics.isNonWorkingDay && !isShootAttendance && metrics.overtimeMinutes > 0) {
    metrics.unapprovedOvertimeMinutes = metrics.overtimeMinutes;
    metrics.overtimeMinutes = 0;
    metrics.overtimeHours = "0.0";
    metrics.overtimeFormatted = formatMinutes(0);
    metrics.overtimeRequiresApproval = true;
  } else if (policy.requireOtApproval && !isShootAttendance && metrics.overtimeMinutes > 0) {
    metrics.pendingOvertimeMinutes = metrics.overtimeMinutes;
    metrics.overtimeMinutes = 0;
    metrics.overtimeHours = "0.0";
    metrics.overtimeFormatted = formatMinutes(0);
    metrics.overtimeRequiresApproval = true;
  }

  // Preserve WFH status through checkout
  if (attendance.status === "WORK_FROM_HOME") {
    metrics.status = "WORK_FROM_HOME";
  }

  // Preserve the mode selected at punch-in when punching out. Shoot is stored in wfhNote.
  const effectiveWorkMode = attendance.wfhNote?.startsWith("SHOOT:") ? "SHOOT" : (workMode || "OFFICE");
  const isAnyTimeShift = flexiblePunching;
  const checkoutGeofence = skipGeofence || source === "BIOMETRIC" || isAnyTimeShift
    ? { isBypassed: true, bypassReason: source === "BIOMETRIC" ? "BIOMETRIC_DEVICE" : isAnyTimeShift ? "ANY_TIME_SHIFT" : "DEVICE" }
    : await assertPauseGeofence({ organizationId, employee, attendance, latitude, longitude, accuracy, label: "Punch-out", userId, actorRole });
  const checkOutLocation = await resolvePunchLocation({
    locationLabel,
    latitude,
    longitude,
    workMode: effectiveWorkMode,
    branchName: branchNameIfInside(attendance.branch || employee.branch, latitude, longitude),
  });

  const updatedAttendance = await prisma.$transaction(async (tx) => {
    if (activePauseType) {
      await tx.attendanceEvent.create({
        data: {
          attendanceId: attendance.id,
          type: pauseTypes[activePauseType].end,
          timestamp: checkOutTime,
          latitude: latitude ? String(latitude) : null,
          longitude: longitude ? String(longitude) : null,
          isBypassed: false,
        },
      });
    }

    const updated = await tx.attendance.update({
      where: { id: attendance.id },
      data: {
        checkOut: checkOutTime,
        checkOutLatitude: latitude ? String(latitude) : null,
        checkOutLongitude: longitude ? String(longitude) : null,
        checkOutLocation,
        workingMinutes: metrics.workingMinutes,
        breakMinutes: totalBreakMinutes,
        lunchMinutes: totalLunchMinutes,
        pausedMinutes: totalPausedMinutes,
        lateMinutes: metrics.lateMinutes !== undefined ? metrics.lateMinutes : (attendance.lateMinutes || 0),
        earlyMinutes: metrics.earlyMinutes || 0,
        overtimeMinutes: metrics.overtimeMinutes || 0,
        status: metrics.status || attendance.status,
      },
    });

    const flexibleShiftOtRequest = (attendance.overtimeRequests || []).find((request) =>
      ["PENDING", "APPROVED"].includes(request.status) && /^(SHIFT_PUNCH_OT:|FLEXIBLE_SHIFT_OT:)/.test(String(request.reason || ""))
    );
    if (flexibleShiftOtRequest) {
      const requestStart = resolvePunchVerifiedOtStart({
        isFlexibleShift: Boolean(employee.flexiblePunching || attendance.shift?.flexiblePunching),
        requestCreatedAt: flexibleShiftOtRequest.createdAt || checkOutTime,
        attendanceDate: attendance.date,
        plannedStartTime: flexibleShiftOtRequest.plannedStartTime,
        shift,
        timeZone: timezone,
      });
      const actualMinutes = calculatePunchVerifiedOtMinutes({
        requestedMinutes: flexibleShiftOtRequest.requestedMinutes,
        requestedAt: requestStart,
        checkOutAt: checkOutTime,
        events: attendance.events || [],
      });
      const checkoutParts = new Intl.DateTimeFormat("en-GB", {
        timeZone: timezone,
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }).formatToParts(checkOutTime).reduce((parts, part) => {
        if (part.type === "hour" || part.type === "minute") parts[part.type] = part.value;
        return parts;
      }, {});
      await tx.overtimeRequest.update({
        where: { id: flexibleShiftOtRequest.id },
        data: {
          requestedMinutes: actualMinutes,
          plannedEndTime: `${checkoutParts.hour}:${checkoutParts.minute}`,
          ...(actualMinutes === 0
            ? { status: "REJECTED", approvedMinutes: null, reviewNote: "Punch-out did not verify any overtime from the eligible OT start." }
            : {
                ...(flexibleShiftOtRequest.status === "APPROVED"
                  ? { approvedMinutes: Math.min(Number(flexibleShiftOtRequest.approvedMinutes ?? flexibleShiftOtRequest.requestedMinutes), actualMinutes) }
                  : {}),
                reviewNote: `Punch-out verified ${actualMinutes} minute(s).${flexibleShiftOtRequest.status === "APPROVED" ? " HR approval confirmed." : " Awaiting HR approval."}`,
              }),
        },
      });
      if (actualMinutes > 0 && flexibleShiftOtRequest.status === "APPROVED") {
        const approvedMinutes = Math.min(Number(flexibleShiftOtRequest.approvedMinutes ?? flexibleShiftOtRequest.requestedMinutes), actualMinutes);
        await tx.attendance.update({ where: { id: attendance.id }, data: { overtimeMinutes: approvedMinutes } });
      }
    }

    // Working a rest day, holiday or approved-leave day earns comp-off. This was
    // advertised by the product but never actually credited.
    if (isNonWorkingDay && calculatedWorkingMinutes >= 240) {
      const earnedDays = calculatedWorkingMinutes >= 480 ? 1 : 0.5;
      const balance = await tx.compOffBalance.upsert({
        where: { employeeId: employee.id },
        update: { creditedDays: { increment: earnedDays } },
        create: {
          organizationId,
          employeeId: employee.id,
          creditedDays: earnedDays,
          usedDays: 0,
        },
      });

      const alreadyCredited = await tx.compOffTransaction.findFirst({
        where: {
          compOffBalanceId: balance.id,
          type: "CREDIT",
          referenceDate: attendanceDate,
        },
      });

      if (!alreadyCredited) {
        // Credits lapse after 90 days unless used.
        const expiresAt = new Date(attendanceDate);
        expiresAt.setUTCDate(expiresAt.getUTCDate() + 90);

        await tx.compOffTransaction.create({
          data: {
            compOffBalanceId: balance.id,
            type: "CREDIT",
            days: earnedDays,
            reason: "Worked on a rest day / holiday",
            referenceDate: attendanceDate,
            expiresAt,
          },
        });
      } else {
        // Undo the increment above; this day was already credited.
        await tx.compOffBalance.update({
          where: { employeeId: employee.id },
          data: { creditedDays: { decrement: earnedDays } },
        });
      }
    }

    // Overtime that needs sign-off is raised as a request so a reviewer can act
    // on it, instead of being silently discarded.
    if (metrics.pendingOvertimeMinutes > 0) {
      const existingRequest = await tx.overtimeRequest.findFirst({
        where: { attendanceId: attendance.id, status: "PENDING" },
      });
      if (!existingRequest) {
        await tx.overtimeRequest.create({
          data: {
            organizationId,
            employeeId: employee.id,
            attendanceId: attendance.id,
            requestedMinutes: metrics.pendingOvertimeMinutes,
            reason: "Auto-raised from checkout — organization requires overtime approval",
            status: "PENDING",
          },
        });
      }
    }

    await tx.attendanceEvent.create({
      data: {
        attendanceId: attendance.id,
        type: "CHECK_OUT",
        ...(punchMethod ? { method: punchMethod } : source ? { method: source } : {}),
        timestamp: checkOutTime,
        latitude: latitude ? String(latitude) : null,
        longitude: longitude ? String(longitude) : null,
        accuracy: accuracy ? String(accuracy) : null,
        isBypassed: checkoutGeofence.isBypassed,
        bypassReason: checkoutGeofence.bypassReason || effectiveWorkMode || "GEOFENCE_FLEXIBLE",
        ...(durableClientEventId(organizationId, employee.userId || userId, clientEventId)
          ? { clientEventId: durableClientEventId(organizationId, employee.userId || userId, clientEventId) }
          : {}),
      },
    });

    return updated;
  });

  const checkoutMessage = metrics.isNonWorkingDay
    ? `Punched out. ${metrics.workingFormatted} logged as Overtime (OT worked on rest day/leave).`
    : metrics.lateArrivalWaived
    ? `Punched out. ${metrics.workingFormatted} logged (Full shift completed — late arrival waived).`
    : `Punched out. Working: ${metrics.workingFormatted}, Breaks: ${metrics.breakFormatted || "0m"}`;

  // Checkout-created overtime requests must reach HR/admin reviewers just
  // like manually submitted overtime requests. The minutes remain zero on
  // attendance until approval, so they cannot enter payroll early.
  if (metrics.pendingOvertimeMinutes > 0) {
    void notificationService.notifyReviewersOfRequest({
      organizationId,
      employeeId: employee.id,
      title: "New overtime request",
      summary: `requested ${metrics.pendingOvertimeMinutes} minute(s) of overtime from the punch-out record.`,
    });
  }

  publishAttendanceUpdate({ organizationId, employeeId: employee.id, attendanceId: updatedAttendance.id, action: "CHECK_OUT", status: updatedAttendance.status, date: updatedAttendance.date, checkIn: updatedAttendance.checkIn, checkOut: updatedAttendance.checkOut, workingMinutes: updatedAttendance.workingMinutes });
  return {
    success: true,
    message: checkoutMessage,
    attendance: updatedAttendance,
    metrics: {
      elapsedMinutes,
      elapsedFormatted: formatMinutes(elapsedMinutes),
      breakMinutes: totalBreakMinutes,
      breakFormatted: formatMinutes(totalBreakMinutes),
      workingMinutes: metrics.workingMinutes,
      workingHours: (metrics.workingMinutes / 60).toFixed(1),
      workingFormatted: metrics.workingFormatted,
      earlyMinutes: metrics.earlyMinutes || 0,
      earlyFormatted: metrics.earlyFormatted,
      overtimeMinutes: metrics.overtimeMinutes || 0,
      overtimeHours: ((metrics.overtimeMinutes || 0) / 60).toFixed(1),
      overtimeFormatted: metrics.overtimeFormatted,
      status: metrics.status || updatedAttendance.status,
    },
  };
};

// ─────────────────────────────────────────────────────────────────────────────
// Break Start / End
// ─────────────────────────────────────────────────────────────────────────────

const pauseTypes = {
  BREAK: { start: "BREAK_START", end: "BREAK_END", field: "breakMinutes", label: "Break" },
  LUNCH: { start: "LUNCH_START", end: "LUNCH_END", field: "lunchMinutes", label: "Lunch" },
  PAUSE: { start: "PAUSE_START", end: "PAUSE_END", field: "pausedMinutes", label: "Shift pause" },
};

/** "BREAK" | "LUNCH" | "PAUSE" when the event opens one, otherwise null. */
const pauseTypeStartedBy = (event) => Object.keys(pauseTypes).find((kind) => pauseTypes[kind].start === event?.type) || null;

const startPause = async ({ userId, employeeId, organizationId, latitude, longitude, accuracy, timestamp, actorRole = null, pauseType = "BREAK" }) => {
  const config = pauseTypes[pauseType] || pauseTypes.BREAK;
  const employee = await resolveEmployee(userId, employeeId, organizationId, actorRole);
  const timezone = await getOrgTimezone(organizationId);
  const eventTime = assertPunchTimestamp(timestamp, { actorRole, source: "WEB" });
  const attendance = await findOpenAttendance(employee.id, organizationId, eventTime, { events: { orderBy: { timestamp: "desc" } }, shift: true });
  if (!attendance?.checkIn) { const error = new Error(`You must punch in before taking ${config.label.toLowerCase()}`); error.statusCode = 400; throw error; }
  if (attendance.checkOut) { const error = new Error(`Cannot take ${config.label.toLowerCase()} after punching out`); error.statusCode = 400; throw error; }
  const openType = pauseTypeStartedBy(attendance.events[0]);
  if (openType) { const error = new Error(openType === "PAUSE" ? "Your shift is paused. Continue the shift first" : `You are already on ${openType === "LUNCH" ? "lunch" : "a break"}`); error.statusCode = 400; throw error; }
  if (pauseType === "PAUSE" && !isFlexiblePunching(employee, attendance.shift)) { const error = new Error("Pause shift is available only on flexible shifts"); error.statusCode = 400; throw error; }
  const location = await assertPauseGeofence({ organizationId, employee, attendance, latitude, longitude, accuracy, label: config.label, userId, actorRole });
  const event = await prisma.attendanceEvent.create({ data: { attendanceId: attendance.id, type: config.start, timestamp: eventTime, latitude: latitude ? String(latitude) : null, longitude: longitude ? String(longitude) : null, isBypassed: location.isBypassed, bypassReason: location.bypassReason } });
  
  // Notify Manager, HR and admins of break/lunch start.
  try {
    void notificationService.notifyPauseObservers({
      organizationId,
      employeeId: employee.id,
      title: `${config.label} Started`,
      summary: `started ${config.label.toLowerCase()} at ${formatLocalTime(eventTime, timezone)}`,
      type: "ATTENDANCE",
    });
  } catch (err) {
    console.warn("[PauseNotification] Failed to alert reviewers:", err.message);
  }

  return { success: true, message: `${config.label} started at ${formatLocalTime(eventTime, timezone)}`, event, attendance };
};

const endPause = async ({ userId, employeeId, organizationId, latitude, longitude, accuracy, timestamp, actorRole = null, pauseType = "BREAK" }) => {
  const config = pauseTypes[pauseType] || pauseTypes.BREAK;
  const employee = await resolveEmployee(userId, employeeId, organizationId, actorRole);
  const timezone = await getOrgTimezone(organizationId);
  const eventTime = assertPunchTimestamp(timestamp, { actorRole, source: "WEB" });
  const attendance = await findOpenAttendance(employee.id, organizationId, eventTime, { events: { orderBy: { timestamp: "desc" } }, shift: true });
  if (!attendance?.checkIn) { const error = new Error("No active attendance record found for today"); error.statusCode = 400; throw error; }
  const lastStart = attendance.events.find((e) => e.type === config.start);
  const lastEnd = attendance.events.find((e) => e.type === config.end);
  if (!lastStart || (lastEnd && new Date(lastEnd.timestamp) >= new Date(lastStart.timestamp))) { const error = new Error(`No active ${config.label.toLowerCase()} to end`); error.statusCode = 400; throw error; }
  const location = await assertPauseGeofence({ organizationId, employee, attendance, latitude, longitude, accuracy, label: config.label, userId, actorRole });
  const durationSeconds = Math.max(0, Math.floor((eventTime.getTime() - new Date(lastStart.timestamp).getTime()) / 1000));
  const durationMinutes = Math.max(0, Math.floor(durationSeconds / 60));
  const updatedAttendance = await prisma.$transaction(async (tx) => {
    const record = await tx.attendance.update({ where: { id: attendance.id }, data: { [config.field]: (attendance[config.field] || 0) + durationMinutes } });
    const event = await tx.attendanceEvent.create({ data: { attendanceId: attendance.id, type: config.end, timestamp: eventTime, latitude: latitude ? String(latitude) : null, longitude: longitude ? String(longitude) : null, isBypassed: location.isBypassed, bypassReason: location.bypassReason } });
    return { ...record, event };
  });

  // Notify Manager, HR and admins of break/lunch end with duration.
  try {
    void notificationService.notifyPauseObservers({
      organizationId,
      employeeId: employee.id,
      title: `${config.label} Ended`,
      summary: `ended ${config.label.toLowerCase()} (Duration: ${formatDurationSeconds(durationSeconds)})`,
      type: "ATTENDANCE",
    });
    // A shift pause has no allowance, so it can never exceed one.
    const allowedMinutes = pauseType === "PAUSE"
      ? 0
      : config.label === "Break"
      ? (attendance.shift?.breakIncluded === false ? 0 : Number(attendance.shift?.breakMinutes || 0))
      : (attendance.shift?.lunchIncluded === false ? 0 : Number(attendance.shift?.lunchMinutes || 0));
    if (allowedMinutes > 0 && durationMinutes > allowedMinutes) {
      void notificationService.notifyPauseObservers({
        organizationId,
        employeeId: employee.id,
        title: `${config.label} Limit Exceeded`,
        summary: `exceeded the allowed ${allowedMinutes} minute ${config.label.toLowerCase()} limit by ${durationMinutes - allowedMinutes} minute(s)`,
        type: "ATTENDANCE",
      });
    }
  } catch (err) {
    console.warn("[PauseNotification] Failed to alert reviewers:", err.message);
  }

  return { success: true, message: `${config.label} ended. Duration: ${formatDurationSeconds(durationSeconds)}`, durationMinutes, durationSeconds, totalBreakMinutes: updatedAttendance.breakMinutes, totalLunchMinutes: updatedAttendance.lunchMinutes, totalPausedMinutes: updatedAttendance.pausedMinutes, attendance: updatedAttendance };
};

const startBreak = (args) => startPause({ ...args, pauseType: "BREAK" });
const endBreak = (args) => endPause({ ...args, pauseType: "BREAK" });
const startLunch = (args) => startPause({ ...args, pauseType: "LUNCH" });
const endLunch = (args) => endPause({ ...args, pauseType: "LUNCH" });
const startShiftPause = (args) => startPause({ ...args, pauseType: "PAUSE" });
const endShiftPause = (args) => endPause({ ...args, pauseType: "PAUSE" });

const getBreakDetails = async ({ userId, employeeId, organizationId, attendanceId }) => {
  let attendance;
  if (attendanceId) attendance = await prisma.attendance.findFirst({ where: { id: attendanceId, organizationId }, include: { events: { orderBy: { timestamp: "asc" } } } });
  else {
    const employee = await resolveEmployee(userId, employeeId, organizationId);
    attendance = await findOpenAttendance(employee.id, organizationId, new Date(), { events: { orderBy: { timestamp: "asc" } } });
  }
  if (!attendance) { const error = new Error("Attendance record not found"); error.statusCode = 404; throw error; }
  const grouped = { BREAK: [], LUNCH: [] };
  const open = { BREAK: null, LUNCH: null };
  for (const event of attendance.events) {
    const kind = event.type === "BREAK_START" || event.type === "BREAK_END" ? "BREAK" : event.type === "LUNCH_START" || event.type === "LUNCH_END" ? "LUNCH" : null;
    if (!kind) continue;
    if (event.type === pauseTypes[kind].start) open[kind] = event;
    else if (event.type === pauseTypes[kind].end && open[kind]) {
      const durationSeconds = Math.max(0, Math.floor((new Date(event.timestamp).getTime() - new Date(open[kind].timestamp).getTime()) / 1000));
      grouped[kind].push({ startTime: open[kind].timestamp, endTime: event.timestamp, durationMinutes: Math.floor(durationSeconds / 60), durationSeconds, durationFormatted: formatDurationSeconds(durationSeconds) });
      open[kind] = null;
    }
  }
  for (const kind of ["BREAK", "LUNCH"]) if (open[kind]) {
    const durationSeconds = Math.max(0, Math.floor((Date.now() - new Date(open[kind].timestamp).getTime()) / 1000));
    grouped[kind].push({ startTime: open[kind].timestamp, endTime: null, durationMinutes: Math.floor(durationSeconds / 60), durationSeconds, durationFormatted: formatDurationSeconds(durationSeconds), isActive: true });
  }
  const totalBreakMinutes = attendance.breakMinutes || 0;
  const totalLunchMinutes = attendance.lunchMinutes || 0;
  return { success: true, attendanceId: attendance.id, totalBreakMinutes, totalBreakFormatted: formatMinutes(totalBreakMinutes), totalLunchMinutes, totalLunchFormatted: formatMinutes(totalLunchMinutes), totalPauseMinutes: totalBreakMinutes + totalLunchMinutes, totalPauseFormatted: formatMinutes(totalBreakMinutes + totalLunchMinutes), breakCount: grouped.BREAK.length, lunchCount: grouped.LUNCH.length, breaks: grouped.BREAK, lunches: grouped.LUNCH };
};
// Admin Direct Mark (no GPS needed, bypasses all checks)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Allows Admin/Manager to directly set attendance status for any employee.
 * Also supports marking WEEK_OFF, HOLIDAY, ON_LEAVE without going through
 * the correction request flow.
 */
const adminMarkAttendance = async ({ adminUserId, organizationId, employeeId, date, status, leaveTypeId, checkIn, checkOut, breakMinutes, lunchMinutes, reason }) => {
  const validStatuses = ["PRESENT", "ABSENT", "LATE", "HALF_DAY", "SHORT_HOURS", "ON_LEAVE", "HOLIDAY", "WEEK_OFF", "WORK_FROM_HOME"];
  if (!validStatuses.includes(status)) {
    const error = new Error(`Invalid status. Allowed: ${validStatuses.join(", ")}`);
    error.statusCode = 400;
    throw error;
  }

  let selectedLeaveType = null;
  if (status === "ON_LEAVE") {
    selectedLeaveType = leaveTypeId
      ? await prisma.leaveType.findFirst({ where: { id: leaveTypeId, organizationId, isActive: true } })
      : null;
    if (!selectedLeaveType) {
      const error = new Error("A valid leave type is required when marking On leave");
      error.statusCode = 400;
      throw error;
    }
  }

  const employee = await prisma.employee.findFirst({
    where: { id: employeeId, organizationId, user: workforceUserFilter },
    include: { shift: true },
  });
  if (!employee) {
    const error = new Error("Employee not found in this organization");
    error.statusCode = 404;
    throw error;
  }

  const targetDate = await getOrgDateOnly(organizationId, new Date(date));
  const shift = await resolveShift(employee, organizationId, new Date(date));
  const timezone = await getOrgTimezone(organizationId);
  const policy = await getPolicy(organizationId);
  // Manual corrections may replace the punches on an existing row. Reuse its
  // recorded pauses so recalculating company/productive hours does not erase
  // break or lunch time from the half-day/short-hours decision.
  const existingAttendance = prisma.attendance?.findUnique
    ? await prisma.attendance.findUnique({
        where: { employeeId_date: { employeeId, date: targetDate } },
        select: { breakMinutes: true, lunchMinutes: true, pausedMinutes: true, status: true, checkIn: true, checkOut: true },
      })
    : null;
  const existingBreakMinutes = Number(existingAttendance?.breakMinutes || 0);
  const existingLunchMinutes = Number(existingAttendance?.lunchMinutes || 0);
  const validatePauseMinutes = (value, label) => {
    if (value === undefined || value === null || value === "") return undefined;
    const minutes = Number(value);
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > 1440) {
      const error = new Error(`${label} must be a whole number between 0 and 1440`);
      error.statusCode = 400;
      throw error;
    }
    return minutes;
  };
  const correctedBreakMinutes = validatePauseMinutes(breakMinutes, "Break minutes") ?? existingBreakMinutes;
  const correctedLunchMinutes = validatePauseMinutes(lunchMinutes, "Lunch minutes") ?? existingLunchMinutes;

  // Admin corrections enter wall-clock times for the attendance date. For a
  // flexible or overnight shift, an out time earlier than the in time means
  // the checkout happened after midnight on the following calendar date.
  let normalizedCheckIn = checkIn ? new Date(checkIn) : null;
  let normalizedCheckOut = checkOut ? new Date(checkOut) : null;
  if (normalizedCheckIn && normalizedCheckOut && normalizedCheckOut <= normalizedCheckIn) {
    if (isFlexiblePunching(employee, shift) || isOvernightShift(shift)) {
      normalizedCheckOut = new Date(normalizedCheckOut.getTime() + 24 * 60 * 60 * 1000);
    } else {
      const error = new Error("Punch-out time must be after punch-in time");
      error.statusCode = 400;
      throw error;
    }
  }

  let workingMinutes = 0;
  let lateMinutes = 0;
  let earlyMinutes = 0;
  let overtimeMinutes = 0;
  let attendanceStatus = status;

  if (normalizedCheckIn && normalizedCheckOut && shift) {
    const metrics = evaluateAttendanceAgainstShift(
      { ...shift, flexiblePunching: isFlexiblePunching(employee, shift) },
      normalizedCheckIn,
      normalizedCheckOut,
      correctedBreakMinutes,
      { timeZone: timezone, halfDayThresholdMinutes: policy.halfDayThresholdMinutes, lunchMinutes: correctedLunchMinutes, pausedMinutes: existingAttendance?.pausedMinutes }
    );
    workingMinutes = metrics.workingMinutes;
    lateMinutes = metrics.lateMinutes;
    earlyMinutes = metrics.earlyMinutes;
    overtimeMinutes = metrics.overtimeMinutes;
    // A completed pair of punches owns the duration status. Preserve explicit
    // non-work modes such as leave, holiday, week-off, or WFH.
    if (["PRESENT", "LATE", "SHORT_HOURS"].includes(status)) {
      attendanceStatus = metrics.status;
    } else if (status === "HALF_DAY") {
      // HALF_DAY is an explicit HR/admin decision and must not be silently
      // converted to PRESENT or SHORT_HOURS by the duration evaluator.
      attendanceStatus = "HALF_DAY";
    }
  }

  // The attendance row and its audit trail must land together, otherwise a
  // manual override can be applied with no record of who made it.
  const attendance = await prisma.$transaction(async (tx) => {
    const record = await tx.attendance.upsert({
      where: { employeeId_date: { employeeId, date: targetDate } },
      update: {
        status: attendanceStatus,
        checkIn: normalizedCheckIn || undefined,
        checkOut: normalizedCheckOut || undefined,
        workingMinutes,
        lateMinutes,
        earlyMinutes,
        overtimeMinutes,
        breakMinutes: correctedBreakMinutes,
        lunchMinutes: correctedLunchMinutes,
        breakDeductionEnabledSnapshot: Boolean(policy.breakDeductionEnabled),
        lunchDeductionEnabledSnapshot: Boolean(policy.lunchDeductionEnabled),
      },
      create: {
        organizationId,
        employeeId,
        branchId: employee.branchId || null,
        shiftId: shift?.id || null,
        date: targetDate,
        checkIn: normalizedCheckIn,
        checkOut: normalizedCheckOut,
        status: attendanceStatus,
        workingMinutes,
        lateMinutes,
        earlyMinutes,
        overtimeMinutes,
        breakMinutes: correctedBreakMinutes,
        lunchMinutes: correctedLunchMinutes,
        breakDeductionEnabledSnapshot: Boolean(policy.breakDeductionEnabled),
        lunchDeductionEnabledSnapshot: Boolean(policy.lunchDeductionEnabled),
      },
    });

    if (status === "ON_LEAVE" && selectedLeaveType) {
      const existingLeave = await tx.leaveRequest.findFirst({
        where: { organizationId, employeeId, startDate: targetDate, endDate: targetDate, status: { not: "REJECTED" } },
        orderBy: { createdAt: "desc" },
      });
      const leaveReason = reason?.trim() || `Admin marked ${selectedLeaveType.code} leave`;
      if (existingLeave) {
        await tx.leaveRequest.update({
          where: { id: existingLeave.id },
          data: { leaveTypeId: selectedLeaveType.id, totalDays: 1, reason: leaveReason, status: "APPROVED", reviewedBy: adminUserId, reviewNote: "Directly marked by Admin/HR" },
        });
      } else {
        await tx.leaveRequest.create({
          data: { organizationId, employeeId, leaveTypeId: selectedLeaveType.id, startDate: targetDate, endDate: targetDate, totalDays: 1, reason: leaveReason, status: "APPROVED", reviewedBy: adminUserId, reviewNote: "Directly marked by Admin/HR" },
        });
      }
      const alreadyCosted = existingLeave?.status === "APPROVED" && existingLeave.leaveTypeId === selectedLeaveType.id;
      if (selectedLeaveType.isPaid && !alreadyCosted) {
        await tx.leaveBalance.upsert({
          where: { employeeId_leaveTypeId_year: { employeeId, leaveTypeId: selectedLeaveType.id, year: targetDate.getUTCFullYear() } },
          update: { usedDays: { increment: 1 } },
          create: { organizationId, employeeId, leaveTypeId: selectedLeaveType.id, year: targetDate.getUTCFullYear(), allocatedDays: selectedLeaveType.daysAllowed, usedDays: 1 },
        });
      }
    }

    // Keep direct Admin/HR corrections in the same correction stream used by
    // the attendance table. The audit log is not queryable as a table reason.
    if (reason?.trim()) {
      const existingCorrection = await tx.attendanceCorrection.findFirst({
        where: { attendanceId: record.id, organizationId },
        orderBy: { createdAt: "desc" },
      });

      if (existingCorrection) {
        await tx.attendanceCorrection.update({
          where: { id: existingCorrection.id },
          data: {
            reason: reason.trim(),
            status: "APPROVED",
            reviewedBy: adminUserId,
            reviewNote: "Directly corrected by Admin/HR",
            requestedBreakMinutes: breakMinutes == null || breakMinutes === "" ? undefined : correctedBreakMinutes,
            requestedLunchMinutes: lunchMinutes == null || lunchMinutes === "" ? undefined : correctedLunchMinutes,
          },
        });
      } else {
        await tx.attendanceCorrection.create({
          data: {
            organizationId,
            employeeId,
            attendanceId: record.id,
            date: targetDate,
            requestedCheckIn: checkIn ? new Date(checkIn) : null,
            requestedCheckOut: checkOut ? new Date(checkOut) : null,
            requestedBreakMinutes: breakMinutes == null || breakMinutes === "" ? null : correctedBreakMinutes,
            requestedLunchMinutes: lunchMinutes == null || lunchMinutes === "" ? null : correctedLunchMinutes,
            reason: reason.trim(),
            status: "APPROVED",
            reviewedBy: adminUserId,
            reviewNote: "Directly corrected by Admin/HR",
          },
        });
      }
    }

    await tx.auditLog.create({
      data: {
        organizationId,
        userId: adminUserId,
        action: "UPDATE",
        entity: "ATTENDANCE",
        entityId: record.id,
        employeeId,
        eventType: "ADMIN_CORRECTION",
        details: `Admin manually marked attendance as ${attendanceStatus} on ${date}. ${correctionLogService.describeChange(existingAttendance, record, timezone)}. Reason: ${reason || "N/A"}`,
      },
    });

    return record;
  });

  return {
    success: true,
    message: `Attendance marked as ${attendanceStatus} for ${employee.firstName} ${employee.lastName || ""}`.trim(),
    attendance,
    markedBy: adminUserId,
  };
};

// ─────────────────────────────────────────────────────────────────────────────
// Read Operations
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Why today is a day off for this employee, for the punch screen: approved personal leave,
 * a holiday or company leave (for example Diwali) set by admin or HR. Null on a normal working day.
 */
const weekdayName = (at, timezone) => new Intl.DateTimeFormat("en-IN", { weekday: "long", timeZone: timezone }).format(at);

/**
 * Why today is a day off for this employee, if it is: approved personal leave, a company holiday,
 * company leave, or their weekly off.
 */
const getDayOff = async (organizationId, employee, at = new Date()) => {
  const timezone = await getOrgTimezone(organizationId);
  const dateKey = typeof at === "string" && /^\d{4}-\d{2}-\d{2}$/.test(at)
    ? at
    : getLocalDateOnly(at, timezone).toISOString().slice(0, 10);
  const dateOnly = new Date(`${dateKey}T00:00:00.000Z`);
  const off = await findDayOff(organizationId, employee, dateOnly);
  if (off) return { ...off, date: dateOnly };
  const shift = await resolveShift(employee, organizationId, dateKey);
  if (shift && !isWorkingDay(shift, dateKey, timezone)) {
    const day = new Intl.DateTimeFormat("en-IN", { weekday: "long", timeZone: "UTC" }).format(dateOnly);
    return { kind: "WEEK_OFF", title: day, reason: null, isPaid: true, date: dateOnly };
  }
  return null;
};

/** The sentence shown when punching is closed, naming the day and why. */
const dayOffMessage = (dayOff, at, timezone) => {
  const day = weekdayName(at, timezone);
  if (dayOff.kind === "WEEK_OFF") return `Today is ${day}, your weekly off. Punching is closed. If you have to work today, ask HR or an admin to approve it.`;
  if (dayOff.kind === "HOLIDAY") return `Today is a company holiday (${dayOff.title}). Punching is closed. If you have to work today, ask HR or an admin to approve it.`;
  return `Today is company leave (${dayOff.title}). Punching is closed. If you have to work today, ask HR or an admin to approve it.`;
};

/**
 * A day off requires pre-approval, except an approved shoot or a weekly-off
 * request explicitly submitted for next-day hours review. Admin marking and
 * biometric punches are not blocked.
 */
const assertDayOffWorkApproved = async ({ employee, organizationId, today, at, timezone, dayOff, actorRole, onBehalf, source, approvedShoot }) => {
  if (!dayOff) return null;
  if (source === "BIOMETRIC" || (onBehalf && ADMIN_ROLES.includes(actorRole))) return null;
  // An approved shoot is itself an authorization to work on the date. This is
  // especially important when the shoot falls on a weekly off or holiday;
  // requiring a second, generic day-off-work approval blocks valid shoot punches.
  if (approvedShoot) return approvedShoot;
  const approved = await prisma.dayOffWorkRequest.findFirst({
    where: { employeeId: employee.id, date: today, OR: [{ status: "APPROVED" }, { status: "PENDING", approvalAfterWork: true, dayKind: "WEEK_OFF" }] },
    select: { id: true, reasonType: true },
  });
  if (approved) return approved;
  const error = new Error(dayOffMessage(dayOff, at, timezone));
  error.statusCode = 403;
  error.code = "DAY_OFF_APPROVAL_REQUIRED";
  error.dayOff = { kind: dayOff.kind, title: dayOff.title };
  throw error;
};

const findDayOff = async (organizationId, employee, date) => {
  const branchScope = [{ branchId: null }, ...(employee.branchId ? [{ branchId: employee.branchId }] : [])];
  const [holiday, companyLeave] = await Promise.all([
    prisma.holiday.findFirst({
      where: { organizationId, date, isOptional: false, OR: branchScope },
      select: { name: true },
    }),
    prisma.companyLeave.findFirst({
      where: { organizationId, startDate: { lte: date }, endDate: { gte: date }, OR: branchScope },
      select: { title: true, reason: true, isPaid: true },
    }),
  ]);
  if (companyLeave) return { kind: "COMPANY_LEAVE", title: companyLeave.title, reason: companyLeave.reason || null, isPaid: companyLeave.isPaid };
  if (holiday) return { kind: "HOLIDAY", title: holiday.name, reason: null, isPaid: true };
  return null;
};

const getTodayStatus = async (userId, organizationId, role = "EMPLOYEE") => {
  if (NON_ATTENDANCE_ROLES.includes(role)) {
    return { success: true, hasEmployeeProfile: false, hasCheckedIn: false, hasCheckedOut: false, clockedIn: false, isOnBreak: false, isWorkFromHome: false, attendance: null, nonAttendanceAccount: true };
  }
  const employee = await prisma.employee.findFirst({
    where: { userId, organizationId },
    include: { branch: true, shift: true, department: true },
  });

  if (!employee) {
    return {
      success: true,
      hasEmployeeProfile: false,
      hasCheckedIn: false,
      hasCheckedOut: false,
      clockedIn: false,
      isOnBreak: false,
      isWorkFromHome: false,
      attendance: null,
    };
  }

  const now = new Date();
  const timezone = await getOrgTimezone(organizationId);
  const todayDate = await getOrgDateOnly(organizationId, now);
  const [attendance, policy, dayOffBase, workRequest, approvedShoot, approvedLeaveRows] = await Promise.all([
    findOpenAttendance(employee.id, organizationId, new Date(), {
      shift: true,
      branch: true,
      events: { orderBy: { timestamp: "desc" } },
      overtimeRequests: {
        orderBy: { createdAt: "desc" },
        take: 5,
        select: { id: true, status: true, requestedMinutes: true, approvedMinutes: true, reviewNote: true, otCheckIn: true, otCheckOut: true, plannedStartTime: true, plannedEndTime: true, reason: true },
      },
    }),
    getPolicy(organizationId),
    getDayOff(organizationId, employee, new Date()),
    prisma.dayOffWorkRequest.findFirst({
      where: { employeeId: employee.id, date: todayDate },
      select: { id: true, status: true, reasonType: true, note: true, reviewNote: true, approvalAfterWork: true, createdAt: true, reviewedAt: true },
    }),
    prisma.shootRequest.findFirst({
      where: { organizationId, date: todayDate, status: "APPROVED", participants: { some: { employeeId: employee.id } } },
      select: { id: true, shootName: true, location: true, startTime: true, endTime: true },
    }),
    findApprovedLeaveRows({
      where: { employeeId: employee.id, status: "APPROVED", startDate: { lte: todayDate }, endDate: { gte: todayDate } },
      select: {
        halfDayPeriod: true,
        leaveType: { select: { name: true, isPaid: true } },
      },
    }),
  ]);
  const approvedLeaveToday = resolveApprovedLeave(approvedLeaveRows);
  // Someone already punched in (an approved day of work, or an admin marked them) is never locked out of punching out.
  const personalLeaveDay = approvedLeaveToday
    ? {
        kind: "PERSONAL_LEAVE",
        title: approvedLeaveToday.leaveType?.name || "Approved leave",
        reason: null,
        isPaid: approvedLeaveToday.leaveType?.isPaid ?? true,
        halfDayPeriod: approvedLeaveToday.halfDayPeriod || null,
        // Half-day leave still permits one punch window; the service enforces
        // the exact midpoint when the punch is submitted.
        canPunch: Boolean(approvedLeaveToday.halfDayPeriod),
      }
    : null;
  const dayOff = personalLeaveDay
    ? { ...personalLeaveDay, workRequest: null }
    : dayOffBase
    ? { kind: dayOffBase.kind, title: dayOffBase.title, reason: dayOffBase.reason, isPaid: dayOffBase.isPaid, workRequest: dayOffBase.kind === "PERSONAL_LEAVE" ? null : workRequest || null, canPunch: dayOffBase.kind !== "PERSONAL_LEAVE" && (workRequest?.status === "APPROVED" || Boolean(workRequest?.approvalAfterWork && workRequest?.status === "PENDING") || Boolean(approvedShoot)) }
    : null;

  const activeShift = attendance?.shift || (await resolveShift(employee, organizationId, now));
  const punchingClosed = Boolean(
    activeShift && !employee.flexiblePunching && !activeShift.flexiblePunching && !attendance?.checkIn && !dayOff && !approvedShoot &&
    isShiftPastPunchInCutoff(activeShift, now, timezone)
  );

  const hasCheckedIn = Boolean(attendance?.checkIn);
  const hasCheckedOut = Boolean(attendance?.checkOut);
  const halfDayLeaveActive = Boolean(
    approvedLeaveToday?.halfDayPeriod === "AFTERNOON" &&
    activeShift &&
    isPastHalfDayBoundary(activeShift, now, timezone),
  );
  const clockedIn = hasCheckedIn && !hasCheckedOut;
  const activePauseEvent = attendance?.events?.[0];
  const activePauseType = pauseTypeStartedBy(activePauseEvent);
  const isOnBreak = Boolean(clockedIn && activePauseType);
  const isWorkFromHome = Boolean(
    attendance?.status === "WORK_FROM_HOME" ||
    (attendance?.wfhNote && attendance.wfhNote.toLowerCase().includes("home"))
  );

  return {
    success: true,
    hasEmployeeProfile: true,
    hasCheckedIn,
    hasCheckedOut,
    punchingClosed,
    punchingClosedReason: punchingClosed ? shiftPunchCutoffMessage(activeShift) : null,
    halfDayLeaveActive,
    clockedIn,
    isOnBreak,
    activePauseType,
    activePauseStartedAt: isOnBreak ? activePauseEvent.timestamp : null,
    isWorkFromHome,
    totalBreakMinutes: attendance?.breakMinutes || 0,
    totalLunchMinutes: attendance?.lunchMinutes || 0,
    totalPausedMinutes: attendance?.pausedMinutes || 0,
    totalPauseMinutes: (attendance?.breakMinutes || 0) + (attendance?.lunchMinutes || 0) + (attendance?.pausedMinutes || 0),
    employee: {
      id: employee.id,
      name: `${employee.firstName} ${employee.lastName || ""}`.trim(),
      employeeCode: employee.employeeCode,
      flexiblePunching: Boolean(employee.flexiblePunching),
      branch: employee.branch,
      shift: activeShift,
      department: employee.department ? { id: employee.department.id, name: employee.department.name } : null,
    },
    // Set when today is a holiday or company leave, so the punch screen can say why before anyone punches.
    dayOff,
    approvedShoot,
    // Lets the punch screen tell employees the rule before they tap.
    locationPolicy: {
      mode: policy.geofenceStrict ? "OFFICE_ONLY" : "ANYWHERE",
      allowWfh: policy.allowWfh,
      branchName: employee.branch?.name || null,
      radiusMeters: hasCoordinatePair(employee.branch) ? employee.branch.radiusMeters || 200 : null,
    },
    attendance,
  };
};

const parseLiveDate = (value, label) => {
  if (!value) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value))) {
    const error = new Error(`${label} must use YYYY-MM-DD format`);
    error.statusCode = 400;
    throw error;
  }
  const date = getTodayDateOnly(new Date(`${value}T00:00:00.000Z`));
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    const error = new Error(`${label} is not a valid calendar date`);
    error.statusCode = 400;
    throw error;
  }
  return date;
};

const getLiveToday = async (organizationId, { from, to } = {}) => {
  const timezone = await getOrgTimezone(organizationId);
  const today = getLocalDateOnly(new Date(), timezone);
  const fromDate = parseLiveDate(from, "from") || parseLiveDate(to, "to") || today;
  const toDate = parseLiveDate(to, "to") || fromDate;
  if (fromDate > toDate) {
    const error = new Error("from date cannot be after to date");
    error.statusCode = 400;
    throw error;
  }
  const isToday = fromDate.getTime() === today.getTime() && toDate.getTime() === today.getTime();

  const [employees, attendances] = await Promise.all([
    prisma.employee.findMany({
      where: { organizationId, status: { in: WORKING_STATUSES }, user: workforceUserFilter },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        employeeCode: true,
        designation: true,
        avatarUrl: true,
        avatarStorageKey: true,
        department: { select: { name: true } },
        branch: { select: { id: true, name: true } },
      },
      orderBy: [{ firstName: "asc" }, { lastName: "asc" }],
    }),
    prisma.attendance.findMany({
      where: { organizationId, date: { gte: fromDate, lte: toDate } },
      select: {
        date: true,
        employeeId: true,
        checkIn: true,
        checkOut: true,
        status: true,
        breakMinutes: true,
        lunchMinutes: true,
        checkInLocation: true,
        checkOutLocation: true,
        wfhNote: true,
        events: {
          orderBy: { timestamp: "desc" },
          select: { type: true, timestamp: true },
        },
        branch: { select: { name: true } },
      },
    }),
  ]);

  const recordsByEmployee = new Map();
  attendances.forEach((row) => {
    const records = recordsByEmployee.get(row.employeeId) || [];
    records.push(row);
    recordsByEmployee.set(row.employeeId, records);
  });
  const people = employees.map((employee) => {
    const records = recordsByEmployee.get(employee.id) || [];
    records.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
    const attendance = records[0];
    const name = `${employee.firstName || ""} ${employee.lastName || ""}`.trim() || "Team member";
    const clockedIn = isToday && Boolean(attendance?.checkIn && !attendance?.checkOut && attendance?.date?.getTime() === today.getTime());
    const latestEvent = isToday && attendance?.date?.getTime() === today.getTime() ? attendance?.events?.[0] : null;
    const activePauseType = clockedIn ? pauseTypeStartedBy(latestEvent) : null;
    const activePauseMinutes = activePauseType && latestEvent?.timestamp
      ? Math.max(0, Math.floor((Date.now() - new Date(latestEvent.timestamp).getTime()) / 60000))
      : 0;
    const completedPauseCount = records.reduce((sum, record) => sum + (record.events?.filter((event) => event.type === "BREAK_END" || event.type === "LUNCH_END" || event.type === "PAUSE_END").length || 0), 0);
    const location = attendance
      ? attendance.checkInLocation || attendance.branch?.name || employee.branch?.name || "Location not shared"
      : null;
    const employeeImage = presentEmployeeImage(employee);
    return {
      employeeId: employee.id,
      name,
      avatarUrl: employeeImage?.avatarUrl || null,
      employeeCode: employee.employeeCode,
      designation: employee.designation || "Staff",
      department: employee.department?.name || null,
      branchName: employee.branch?.name || attendance?.branch?.name || null,
      status: attendance?.status || "ABSENT",
      checkIn: attendance?.checkIn || null,
      checkOut: attendance?.checkOut || null,
      checkInLocation: attendance?.checkInLocation || null,
      checkOutLocation: attendance?.checkOutLocation || null,
      location,
      clockedIn,
      isOnBreak: Boolean(activePauseType),
      activePauseType,
      activePauseStartedAt: activePauseType ? latestEvent.timestamp : null,
      activePauseMinutes,
      breakMinutes: records.reduce((sum, record) => sum + Number(record.breakMinutes || 0), 0),
      lunchMinutes: records.reduce((sum, record) => sum + Number(record.lunchMinutes || 0), 0),
      completedPauseCount,
    };
  });

  const activePauses = people.filter((person) => person.isOnBreak);
  const pauseAnalytics = {
    activeCount: activePauses.length,
    activeBreakCount: activePauses.filter((person) => person.activePauseType === "BREAK").length,
    activeLunchCount: activePauses.filter((person) => person.activePauseType === "LUNCH").length,
    totalBreakMinutes: people.reduce((sum, person) => sum + Number(person.breakMinutes || 0) + (person.activePauseType === "BREAK" ? Number(person.activePauseMinutes || 0) : 0), 0),
    totalLunchMinutes: people.reduce((sum, person) => sum + Number(person.lunchMinutes || 0) + (person.activePauseType === "LUNCH" ? Number(person.activePauseMinutes || 0) : 0), 0),
    completedPauseCount: people.reduce((sum, person) => sum + Number(person.completedPauseCount || 0), 0),
    activePeople: activePauses,
  };

  people.sort((a, b) => {
    if (a.clockedIn !== b.clockedIn) return a.clockedIn ? -1 : 1;
    if (Boolean(a.checkIn) !== Boolean(b.checkIn)) return a.checkIn ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  return {
    date: fromDate.getTime() === toDate.getTime() ? fromDate : null,
    from: fromDate,
    to: toDate,
    total: people.length,
    clockedIn: people.filter((person) => person.clockedIn).length,
    punched: people.filter((person) => person.checkIn).length,
    pauseAnalytics,
    people,
  };
};

const getMyAttendance = async (userId, organizationId, { limit = 30, page = 1 }, role) => {
  const employee = await prisma.employee.findFirst({ where: { userId, organizationId } });
  if (!employee) return { records: [], total: 0 };

  const { limit: take, skip, page: curPage } = parsePagination({ page, limit }, { defaultLimit: 30 });

  const [records, total] = await Promise.all([
    prisma.attendance.findMany({
      where: { employeeId: employee.id, organizationId },
      include: {
        branch: { select: { id: true, name: true } },
        shift: { select: { id: true, name: true, startTime: true, endTime: true } },
        events: true,
        // Keep the approval state with the attendance row so clients never
        // have to infer whether the stored overtime minutes are payable.
        overtimeRequests: {
          orderBy: { createdAt: "desc" },
          take: 1,
          select: { id: true, status: true, requestedMinutes: true, approvedMinutes: true, reviewNote: true, otCheckIn: true, otCheckOut: true, plannedStartTime: true, plannedEndTime: true, reason: true },
        },
      },
      orderBy: { date: "desc" },
      take,
      skip,
    }),
    prisma.attendance.count({ where: { employeeId: employee.id, organizationId } }),
  ]);

  return {
    records: ADMIN_ROLES.includes(role) ? records : records.map(withoutPunchLocation),
    total,
    page: curPage,
    totalPages: Math.ceil(total / take),
  };
};

const getAllAttendance = async (organizationId, query = {}) => {
  const { date, employeeId, branchId, employeeBranchId, status, page = 1, limit = 50 } = query;

  const where = { organizationId };
  if (date) where.date = getTodayDateOnly(new Date(date));
  if (employeeId) where.employeeId = employeeId;
  if (branchId && branchId !== "ALL" && branchId !== "") where.branchId = branchId;
  // The branch the employee is assigned to, as opposed to the branch their punch matched.
  if (employeeBranchId && employeeBranchId !== "ALL") where.employee = { branchId: String(employeeBranchId) };
  if (status && status !== "ALL") where.status = status;

  const { limit: take, skip, page: curPage } = parsePagination({ page, limit }, { defaultLimit: 50 });

  const workforceWhere = { ...where, employee: { ...(where.employee || {}), user: workforceUserFilter } };
  const [records, total] = await Promise.all([
    prisma.attendance.findMany({
      where,
      include: {
        employee: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            employeeCode: true,
            designation: true,
            avatarUrl: true,
            avatarStorageKey: true,
            department: { select: { id: true, name: true } },
            user: { select: { email: true, role: true, avatarUrl: true, avatarStorageKey: true } },
          },
        },
        branch: { select: { id: true, name: true } },
        shift: { select: { id: true, name: true, startTime: true, endTime: true } },
        events: true,
      },
      orderBy: { date: "desc" },
      take,
      skip,
    }),
    prisma.attendance.count({ where: workforceWhere }),
  ]);

  const visibleRecords = records
    .filter((record) => !NON_ATTENDANCE_ROLES.includes(record.employee?.user?.role))
    .map(presentAttendanceEmployeeImage);
  return { records: visibleRecords, total, page: curPage, totalPages: Math.ceil(total / take) };
};

const getAttendanceSummary = async (organizationId, targetDate, branchId = null) => {
  const timezone = await getOrgTimezone(organizationId);

  // Punches are stored under the tenant's local calendar date, so "today" must be
  // that date too. Truncating the server's UTC clock would keep showing
  // yesterday's numbers until the tenant's local day catches up with UTC.
  let date;
  if (targetDate) {
    const requested = new Date(targetDate);
    if (Number.isNaN(requested.getTime())) {
      const error = new Error("Invalid date");
      error.statusCode = 400;
      throw error;
    }
    date = getTodayDateOnly(requested);
  } else {
    date = getLocalDateOnly(new Date(), timezone);
  }

  const empWhere = { organizationId, status: { in: WORKING_STATUSES }, user: workforceUserFilter };
  const attWhere = { organizationId, date, employee: { user: workforceUserFilter } };

  if (branchId && branchId !== "ALL" && branchId !== "") {
    empWhere.branchId = branchId;
    attWhere.OR = [{ branchId }, { employee: { branchId } }];
  }

  const holidayWhere = { organizationId, date, isOptional: false };
  if (branchId && branchId !== "ALL" && branchId !== "") {
    holidayWhere.OR = [{ branchId: null }, { branchId }];
  }

  const [totalEmployees, todayAttendances, todayHoliday] = await Promise.all([
    prisma.employee.count({ where: empWhere }),
    prisma.attendance.findMany({ where: { ...attWhere, employee: { user: workforceUserFilter } }, select: { status: true, checkIn: true, checkOut: true } }),
    prisma.holiday.findFirst({ where: holidayWhere }),
  ]);

  let present = 0, late = 0, halfDay = 0, shortHours = 0, onLeave = 0, holidayCount = 0, wfh = 0, weekOff = 0, currentlyClockedIn = 0;
  // Clock-ins by local hour of day (index 0-23), for the "when does the team
  // start" chart. Counted here so the dashboard never has to download rows.
  const hourlyCheckIns = new Array(24).fill(0);
  let totalPunches = 0;

  todayAttendances.forEach((att) => {
    if (att.checkIn) {
      totalPunches++;
      hourlyCheckIns[getZonedParts(att.checkIn, timezone).hour]++;
    }
    if (att.status === "PRESENT") present++;
    if (att.status === "LATE") late++;
    if (att.status === "HALF_DAY") halfDay++;
    if (att.status === "SHORT_HOURS") shortHours++;
    if (att.status === "ON_LEAVE") onLeave++;
    if (att.status === "HOLIDAY") holidayCount++;
    if (att.status === "WORK_FROM_HOME") wfh++;
    if (att.status === "WEEK_OFF") weekOff++;
    if (att.checkIn && !att.checkOut) currentlyClockedIn++;
  });

  const isTodayHoliday = Boolean(todayHoliday);
  const totalMarked = todayAttendances.length;
  const absent = isTodayHoliday ? 0 : Math.max(0, totalEmployees - totalMarked);
  if (isTodayHoliday && holidayCount === 0) {
    holidayCount = Math.max(0, totalEmployees - (present + late + halfDay + shortHours + onLeave + wfh + weekOff));
  }

  return {
    date: date.toISOString().split("T")[0],
    totalEmployees,
    present,
    late,
    halfDay,
    shortHours,
    onLeave,
    wfh,
    weekOff,
    holiday: holidayCount,
    absent,
    isHoliday: isTodayHoliday,
    holidayName: todayHoliday ? todayHoliday.name : null,
    currentlyClockedIn,
    totalPunches,
    hourlyCheckIns,
    timezone,
    attendanceRate: totalEmployees > 0 ? Math.round(((present + late + shortHours + wfh) / totalEmployees) * 100) : 0,
  };
};

/**
 * Today's attendance for every branch: how many of the branch's people are in, on leave, off, or absent.
 * People are counted under their assigned branch. "Off" is a company holiday, company leave or the weekly off;
 * those people are neither present nor absent.
 */
const getBranchSummary = async (organizationId) => {
  const timezone = await getOrgTimezone(organizationId);
  const now = new Date();
  const date = getLocalDateOnly(now, timezone);
  const weekday = getLocalDayOfWeek(now, timezone);

  const [branches, employees, attendances, leaves, holidays, companyLeaves] = await Promise.all([
    prisma.branch.findMany({ where: { organizationId }, select: { id: true, name: true } }),
    prisma.employee.findMany({
      where: { organizationId, status: { in: WORKING_STATUSES }, deletedAt: null, user: workforceUserFilter },
      select: { id: true, branchId: true, shift: { select: { workingDays: true } } },
    }),
    prisma.attendance.findMany({ where: { organizationId, date, employee: { user: workforceUserFilter } }, select: { employeeId: true, status: true, checkIn: true } }),
    prisma.leaveRequest.findMany({
      where: { organizationId, status: "APPROVED", startDate: { lte: date }, endDate: { gte: date } },
      select: { employeeId: true },
    }),
    prisma.holiday.findMany({ where: { organizationId, date, isOptional: false }, select: { branchId: true } }),
    prisma.companyLeave.findMany({ where: { organizationId, startDate: { lte: date }, endDate: { gte: date } }, select: { branchId: true } }),
  ]);

  const statusOf = new Map(attendances.map((a) => [a.employeeId, a.status]));
  const onLeave = new Set(leaves.map((l) => l.employeeId));
  const closedAll = holidays.some((h) => !h.branchId) || companyLeaves.some((c) => !c.branchId);
  const closedBranches = new Set([...holidays, ...companyLeaves].filter((x) => x.branchId).map((x) => x.branchId));

  const blank = (id, name) => ({ id, name, total: 0, present: 0, late: 0, wfh: 0, onLeave: 0, off: 0, absent: 0 });
  const rows = new Map(branches.map((b) => [b.id, blank(b.id, b.name)]));
  const NONE = "none";

  for (const emp of employees) {
    const key = emp.branchId && rows.has(emp.branchId) ? emp.branchId : NONE;
    if (!rows.has(key)) rows.set(key, blank(null, "No branch"));
    const row = rows.get(key);
    row.total += 1;

    const attendance = attendances.find((a) => a.employeeId === emp.id);
    const status = attendance?.checkIn && attendance.status === "ABSENT" ? "PRESENT" : statusOf.get(emp.id);
    if (status) {
      if (["PRESENT", "LATE", "HALF_DAY", "SHORT_HOURS", "WORK_FROM_HOME"].includes(status)) {
        row.present += 1;
        if (status === "LATE") row.late += 1;
        if (status === "WORK_FROM_HOME") row.wfh += 1;
      } else if (status === "ON_LEAVE") row.onLeave += 1;
      else if (status === "HOLIDAY" || status === "WEEK_OFF") row.off += 1;
      else row.absent += 1;
      continue;
    }

    // No record yet today.
    const workingDays = emp.shift?.workingDays;
    const weeklyOff = workingDays ? !workingDays.split(",").map((d) => parseInt(d.trim(), 10)).includes(weekday) : false;
    if (closedAll || (emp.branchId && closedBranches.has(emp.branchId)) || weeklyOff) row.off += 1;
    else if (onLeave.has(emp.id)) row.onLeave += 1;
    else row.absent += 1;
  }

  const list = [...rows.values()].filter((r) => r.total > 0 || r.id).sort((a, b) => (a.id === null) - (b.id === null) || a.name.localeCompare(b.name));
  const totals = list.reduce((sum, r) => {
    for (const k of ["total", "present", "late", "wfh", "onLeave", "off", "absent"]) sum[k] += r[k];
    return sum;
  }, { total: 0, present: 0, late: 0, wfh: 0, onLeave: 0, off: 0, absent: 0 });

  return { success: true, date: date.toISOString().split("T")[0], timezone, branches: list, totals };
};

// Approved shoots are attached to the log by employee + date. Hours come from
// the settlement (HR-approved value first); a rejected settlement is ignored.
const withApprovedShoots = async (organizationId, rows) => {
  if (!rows.length || !prisma.shootRequest?.findMany) return rows;
  const key = (employeeId, date) => `${employeeId}:${new Date(date).toISOString().slice(0, 10)}`;
  const employeeIds = [...new Set(rows.map((row) => row.employeeId))];
  const dates = [...new Set(rows.map((row) => new Date(row.date).getTime()))].map((time) => new Date(time));
  const shoots = await prisma.shootRequest.findMany({
    where: { organizationId, status: "APPROVED", date: { in: dates }, participants: { some: { employeeId: { in: employeeIds } } } },
    select: {
      id: true, date: true, shootName: true, location: true,
      participants: { select: { employeeId: true } },
      settlements: { select: { employeeId: true, status: true, shootMinutes: true, approvedShootMinutes: true } },
    },
    orderBy: { createdAt: "asc" },
  });
  if (!shoots?.length) return rows;
  const byDay = new Map();
  for (const shoot of shoots) {
    for (const { employeeId } of shoot.participants) {
      const settlement = shoot.settlements.find((item) => item.employeeId === employeeId && item.status !== "REJECTED");
      const dayKey = key(employeeId, shoot.date);
      if (!byDay.has(dayKey)) byDay.set(dayKey, []);
      byDay.get(dayKey).push({
        id: shoot.id,
        shootName: shoot.shootName,
        location: shoot.location,
        minutes: settlement ? settlement.approvedShootMinutes ?? settlement.shootMinutes : null,
        settlementStatus: settlement?.status || null,
      });
    }
  }
  return rows.map((row) => {
    const dayShoots = byDay.get(key(row.employeeId, row.date));
    return dayShoots ? { ...row, shoots: dayShoots } : row;
  });
};

/**
 * With one employee selected, the log lists every date: days without a punch record are
 * filled in as holiday, week off, approved leave or absent. Goes back at most a year.
 */
const employeeBlankDays = async ({ organizationId, employeeId, from, to, todayKey, listed, canSeeLocation }) => {
  const employee = await prisma.employee.findFirst({
    where: { id: employeeId, organizationId, deletedAt: null, status: { in: WORKING_STATUSES } },
    select: {
      id: true, firstName: true, lastName: true, employeeCode: true, designation: true, avatarUrl: true, avatarStorageKey: true, branchId: true, dateOfJoining: true, createdAt: true,
      department: { select: { id: true, name: true } },
      user: { select: { email: true, role: true, avatarUrl: true, avatarStorageKey: true } },
      branch: { select: { id: true, name: true, radiusMeters: true, ...(canSeeLocation ? { latitude: true, longitude: true } : {}) } },
      shift: { select: { id: true, name: true, startTime: true, endTime: true, graceMinutes: true, workingDays: true } },
    },
  });
  if (!employee) return [];

  const keyOf = (value) => new Date(value).toISOString().slice(0, 10);
  const first = await prisma.attendance.findFirst({ where: { organizationId, employeeId }, orderBy: { date: "asc" }, select: { date: true } });
  // Days before the person joined, or before they were on this system, are unknown rather than absent.
  const onSystem = [first?.date, employee.createdAt].filter(Boolean).map(keyOf).sort()[0];
  if (!onSystem) return [];
  const end = to && String(to).slice(0, 10) < todayKey ? String(to).slice(0, 10) : todayKey;
  const start = [from ? String(from).slice(0, 10) : addDays(end, -365), onSystem, employee.dateOfJoining ? keyOf(employee.dateOfJoining) : ""].sort().pop();
  if (start > end) return [];

  const startDate = new Date(`${start}T00:00:00.000Z`);
  const endDate = new Date(`${end}T00:00:00.000Z`);
  const branches = { OR: [{ branchId: null }, ...(employee.branchId ? [{ branchId: employee.branchId }] : [])] };
  const [rows, holidays, closures, leaves] = await Promise.all([
    prisma.attendance.findMany({ where: { organizationId, employeeId, date: { gte: startDate, lte: endDate } }, select: { date: true } }),
    prisma.holiday.findMany({ where: { organizationId, isOptional: false, date: { gte: startDate, lte: endDate }, ...branches }, select: { date: true, name: true } }),
    prisma.companyLeave.findMany({ where: { organizationId, startDate: { lte: endDate }, endDate: { gte: startDate }, ...branches }, select: { startDate: true, endDate: true, title: true } }),
    prisma.leaveRequest.findMany({ where: { organizationId, employeeId, status: "APPROVED", startDate: { lte: endDate }, endDate: { gte: startDate } }, select: { startDate: true, endDate: true, leaveType: { select: { id: true, name: true, code: true, isPaid: true } } } }),
  ]);

  const days = missingDays({
    start,
    end,
    todayKey,
    occupied: new Set([...rows, ...listed].map((row) => keyOf(row.date))),
    workingDays: String(employee.shift?.workingDays || "").split(",").map((day) => day.trim()).filter(Boolean).map(Number),
    holidays: holidays.map((item) => ({ date: keyOf(item.date), name: item.name })),
    closures: closures.map((item) => ({ from: keyOf(item.startDate), to: keyOf(item.endDate), name: item.title })),
    leaves: leaves.map((item) => ({ from: keyOf(item.startDate), to: keyOf(item.endDate), leaveType: item.leaveType })),
  });

  const prefix = { HOLIDAY: "virtual-holiday", WEEK_OFF: "virtual-weekoff", ON_LEAVE: "virtual-leave", ABSENT: "virtual-absent" };
  return days.map(({ key, ...day }) => ({
    ...day,
    id: `${prefix[day.status]}-${employee.id}-${key}`,
    organizationId,
    employeeId: employee.id,
    date: new Date(`${key}T00:00:00.000Z`),
    checkIn: null,
    checkOut: null,
    checkInLocation: null,
    checkOutLocation: null,
    employee,
    branch: employee.branch,
    shift: employee.shift,
    events: [],
  }));
};

const getAttendanceHistory = async ({ userId, organizationId, role, employeeId, branchId, departmentId, from, to, status, page = 1, limit = 20 }) => {
  const where = { organizationId, employee: { user: workforceUserFilter } };
  const teamRoles = ["SUPER_ADMIN", "COMPANY_ADMIN", "DEPARTMENT_MANAGER", "TEAM_LEADER", "MANAGER", "HR"];
  const canSeeTeam = teamRoles.includes(role);
  const canSeeLocation = ADMIN_ROLES.includes(role) || role === "HR";

  // Only admins and managers see the team; every other role sees only itself.
  if (!canSeeTeam) {
    const employee = await prisma.employee.findFirst({ where: { userId, organizationId } });
    if (!employee) return { success: true, total: 0, page: 1, limit: parsePagination({ page, limit }, { defaultLimit: 20 }).limit, totalPages: 0, records: [] };
    where.employeeId = employee.id;
  } else if (employeeId) {
    where.employeeId = employeeId;
  }

  // Branch view follows the employee's assigned branch. This keeps records visible
  // even when a punch was matched to a different branch geofence.
  if (canSeeTeam && branchId && branchId !== "ALL") {
    where.employee = { ...where.employee, branchId: String(branchId) };
  }

  if (canSeeTeam && departmentId && departmentId !== "ALL") {
    where.employee = { ...where.employee, departmentId: String(departmentId) };
  }

  if (from || to) {
    where.date = {};
    if (from) where.date.gte = getTodayDateOnly(new Date(from));
    if (to) where.date.lte = getTodayDateOnly(new Date(to));
  }

  const timezone = await getOrgTimezone(organizationId);
  const today = getLocalDateOnly(new Date(), timezone);
  // Punch-out is a derived filter: an open attendance session has a punch-in
  // but no punch-out, regardless of whether its stored status is PRESENT/LATE.
  if (status === "CLIENT_VISIT" || status === "TRAVEL") {
    // Client Visit and Travel are recorded as work-mode prefixes in wfhNote;
    // they intentionally remain independent of the attendance duration status.
    where.checkIn = { not: null };
    where.OR = [
      { wfhNote: { startsWith: `${status}:` } },
      { wfhNote: status },
    ];
  } else if (status === "PUNCH_OUT") {
    where.checkIn = { not: null };
    where.checkOut = null;
    where.status = { not: "ABSENT" };
  } else if (status === "ABSENT") {
    // ABSENT is the authoritative stored status. End-of-day processing also
    // converts missed punch-out sessions to ABSENT while preserving checkIn,
    // so filtering by checkIn = null would hide those valid absent records.
    // The PUNCH_OUT branch above remains exclusive because it explicitly
    // requires an open session and excludes stored ABSENT rows.
    where.status = "ABSENT";
  } else if (status === "HOLIDAY") {
    // Also load no-punch ABSENT rows as candidates: a stale absence on a
    // company holiday is normalized to HOLIDAY below.
    where.OR = [
      { status: "HOLIDAY" },
      { status: "ABSENT", checkIn: null, checkOut: null },
    ];
  } else if (status && status !== "ALL") {
    where.status = status;
  }

  const { limit: take, skip, page: curPage } = parsePagination({ page, limit }, { defaultLimit: 20 });
  // Today + team views may append derived ABSENT rows below. In that case we
  // need the complete filtered set before applying the final in-memory page.
  // For every other query the database page is already the final page.
  // An employee can be absent before the EOD scheduler writes the ABSENT row.
  // The UI commonly uses "This month", so only checking an exact Today range
  // made the Absent tab appear empty during the current day.
  const todayKeyForRange = today.toISOString().slice(0, 10);
  const todayFallsInRange = Boolean(from && to && from <= todayKeyForRange && todayKeyForRange <= to);
  const mayAddVirtualAbsence = canSeeTeam && todayFallsInRange &&
    (!status || status === "ALL" || status === "ABSENT");
  // The UI sends no `status` at all for its "All" tab, so treat undefined as "ALL".
  const showAll = !status || status === "ALL";
  const mayAddVirtualHoliday = Boolean(from || to) && (showAll || status === "HOLIDAY" || status === "WEEK_OFF" || status === "ABSENT");
  const oneEmployee = typeof where.employeeId === "string" ? where.employeeId : null;
  const fillBlankDays = Boolean(oneEmployee) && (showAll || ["ABSENT", "ON_LEAVE", "HOLIDAY", "WEEK_OFF"].includes(status));
  const needsVirtualRows = mayAddVirtualAbsence || mayAddVirtualHoliday || fillBlankDays;

  const [records, total] = await Promise.all([
    prisma.attendance.findMany({
      where,
      include: {
        employee: {
          select: {
            id: true, firstName: true, lastName: true, employeeCode: true, designation: true, avatarUrl: true, avatarStorageKey: true,
            department: { select: { id: true, name: true } },
            user: { select: { email: true, role: true, avatarUrl: true, avatarStorageKey: true } },
          },
        },
        branch: { select: { id: true, name: true, radiusMeters: true, ...(canSeeLocation ? { latitude: true, longitude: true } : {}) } },
        shift: { select: { id: true, name: true, startTime: true, endTime: true, graceMinutes: true } },
        events: { orderBy: { timestamp: "asc" } },
        overtimeRequests: {
          orderBy: { createdAt: "desc" },
          take: 1,
          select: { id: true, status: true, requestedMinutes: true, approvedMinutes: true, reviewNote: true, otCheckIn: true, otCheckOut: true, plannedStartTime: true, plannedEndTime: true, reason: true },
        },
      },
      orderBy: { date: "desc" },
      ...(needsVirtualRows ? {} : { take, skip }),
    }),
    prisma.attendance.count({ where }),
  ]);

  // Absence is a derived state during the day. The scheduled EOD marker may
  // not have created an ABSENT row yet, so Today + Absent also includes
  // working employees with no attendance row and no approved day off.
  let virtualAbsent = [];
  const todayKey = today.toISOString().slice(0, 10);
  const todayInSelectedRange = Boolean(from && to && from <= todayKey && todayKey <= to);
  if (canSeeTeam && todayInSelectedRange && (!status || status === "ALL" || status === "ABSENT")) {
    const [employees, todayAttendances, approvedLeaves, holidays, companyLeaves] = await Promise.all([
      prisma.employee.findMany({
        where: {
          organizationId,
          deletedAt: null,
          status: { in: WORKING_STATUSES },
          user: workforceUserFilter,
          ...(employeeId ? { id: employeeId } : {}),
          ...(branchId && branchId !== "ALL" ? { branchId: String(branchId) } : {}),
        },
        select: {
          id: true, firstName: true, lastName: true, employeeCode: true, designation: true, avatarUrl: true, avatarStorageKey: true, branchId: true,
          department: { select: { id: true, name: true } },
          user: { select: { email: true, role: true, avatarUrl: true, avatarStorageKey: true } },
          branch: { select: { id: true, name: true, radiusMeters: true, ...(canSeeLocation ? { latitude: true, longitude: true } : {}) } },
          shift: { select: { id: true, name: true, startTime: true, endTime: true, graceMinutes: true, workingDays: true } },
        },
      }),
      prisma.attendance.findMany({ where: { organizationId, date: today }, select: { employeeId: true } }),
      prisma.leaveRequest.findMany({ where: { organizationId, status: "APPROVED", startDate: { lte: today }, endDate: { gte: today } }, select: { employeeId: true } }),
      prisma.holiday.findMany({ where: { organizationId, date: today, isOptional: false }, select: { branchId: true } }),
      prisma.companyLeave.findMany({ where: { organizationId, startDate: { lte: today }, endDate: { gte: today } }, select: { branchId: true } }),
    ]);
    const marked = new Set(todayAttendances.map((row) => row.employeeId));
    const onLeave = new Set(approvedLeaves.map((row) => row.employeeId));
    const closedAll = holidays.some((row) => !row.branchId) || companyLeaves.some((row) => !row.branchId);
    const closedBranches = new Set([...holidays, ...companyLeaves].filter((row) => row.branchId).map((row) => row.branchId));
    const weekday = today.getUTCDay();

    virtualAbsent = employees.filter((employee) => {
      const workingDays = employee.shift?.workingDays;
      const weeklyOff = workingDays ? !workingDays.split(",").map((day) => Number(day.trim())).includes(weekday) : false;
      const off = closedAll || (employee.branchId && closedBranches.has(employee.branchId)) || weeklyOff;
      return !marked.has(employee.id) && !onLeave.has(employee.id) && !off;
    }).map((employee) => ({
      id: `virtual-absent-${employee.id}-${todayKey}`,
      organizationId,
      employeeId: employee.id,
      date: today,
      status: "ABSENT",
      checkIn: null,
      checkOut: null,
      checkInLocation: null,
      checkOutLocation: null,
      employee,
      branch: employee.branch,
      shift: employee.shift,
      events: [],
    }));
  }

  // Holidays are calendar records, not punch records. Create a visible row
  // for every employee covered by a company/branch holiday when no attendance
  // row exists for that date. This keeps the attendance log complete for both
  // admins and employees, including historical date ranges.
  let virtualHoliday = [];
  let virtualWeekOff = [];
  const holidayByEmployeeDate = new Map();
  const dateKey = (value) => new Date(value).toISOString().slice(0, 10);
  if (mayAddVirtualHoliday) {
    const holidayDateWhere = {};
    if (from) holidayDateWhere.gte = getTodayDateOnly(new Date(from));
    if (to) holidayDateWhere.lte = getTodayDateOnly(new Date(to));

    const employeeWhere = {
      organizationId,
      deletedAt: null,
      status: { in: WORKING_STATUSES },
      user: workforceUserFilter,
      ...(employeeId ? { id: employeeId } : {}),
      ...(canSeeTeam && branchId && branchId !== "ALL" ? { branchId: String(branchId) } : {}),
    };
    if (!canSeeTeam) {
      const ownEmployee = await prisma.employee.findFirst({ where: { userId, organizationId }, select: { id: true } });
      employeeWhere.id = ownEmployee?.id || "__no_employee__";
    }

    const [holidayCalendar, companyLeaveCalendar, holidayAttendance] = await Promise.all([
      prisma.holiday.findMany({
        where: {
          organizationId,
          ...(Object.keys(holidayDateWhere).length ? { date: holidayDateWhere } : {}),
        },
        select: { date: true, name: true, branchId: true },
        orderBy: { date: "asc" },
      }),
      prisma.companyLeave.findMany({
        where: {
          organizationId,
          ...(from ? { endDate: { gte: getTodayDateOnly(new Date(from)) } } : {}),
          ...(to ? { startDate: { lte: getTodayDateOnly(new Date(to)) } } : {}),
        },
        select: { startDate: true, endDate: true, title: true, branchId: true },
      }),
      prisma.attendance.findMany({
        where: {
          organizationId,
          ...(Object.keys(holidayDateWhere).length ? { date: holidayDateWhere } : {}),
          ...(employeeId ? { employeeId } : {}),
        },
        select: { employeeId: true, date: true },
      }),
      
    ]);
    const holidayEmployees = await prisma.employee.findMany({
      where: employeeWhere,
      select: {
        id: true, firstName: true, lastName: true, employeeCode: true, designation: true, avatarUrl: true, avatarStorageKey: true, branchId: true, dateOfJoining: true,
        department: { select: { id: true, name: true } },
        user: { select: { email: true, role: true, avatarUrl: true, avatarStorageKey: true } },
        branch: { select: { id: true, name: true, radiusMeters: true, ...(canSeeLocation ? { latitude: true, longitude: true } : {}) } },
        shift: { select: { id: true, name: true, startTime: true, endTime: true, graceMinutes: true, workingDays: true } },
      },
    });
    const alreadyRecorded = new Set(holidayAttendance.map((row) => `${row.employeeId}:${row.date.toISOString().slice(0, 10)}`));
    const holidayByDate = new Map();
    holidayCalendar.forEach((holiday) => holidayByDate.set(dateKey(holiday.date), { name: holiday.name, type: "HOLIDAY" }));
    companyLeaveCalendar.forEach((leave) => {
      const start = new Date(leave.startDate);
      const end = new Date(leave.endDate);
      for (let cursor = new Date(start); cursor <= end; cursor.setUTCDate(cursor.getUTCDate() + 1)) {
        const key = dateKey(cursor);
        if ((!from || key >= from) && (!to || key <= to)) {
          holidayByDate.set(key, { name: leave.title, type: "COMPANY_LEAVE" });
        }
      }
    });
    for (const [key, calendarDay] of holidayByDate) {
      for (const employee of holidayEmployees) {
        const holiday = holidayCalendar.find((item) => dateKey(item.date) === key && (!item.branchId || item.branchId === employee.branchId));
        const companyLeave = companyLeaveCalendar.find((item) => {
          const start = dateKey(item.startDate);
          const end = dateKey(item.endDate);
          return key >= start && key <= end && (!item.branchId || item.branchId === employee.branchId);
        });
        if (!holiday && !companyLeave) continue;
        const holidayInfo = {
          name: holiday?.name || companyLeave?.title || calendarDay.name,
          type: holiday ? "HOLIDAY" : "COMPANY_LEAVE",
        };
        holidayByEmployeeDate.set(`${employee.id}:${key}`, holidayInfo);
        if (alreadyRecorded.has(`${employee.id}:${key}`)) continue;
        virtualHoliday.push({
          id: `virtual-holiday-${employee.id}-${key}`,
          organizationId,
          employeeId: employee.id,
          date: new Date(`${key}T00:00:00.000Z`),
          status: "HOLIDAY",
          holidayName: holidayInfo.name,
          holidayType: holidayInfo.type,
          checkIn: null,
          checkOut: null,
          checkInLocation: null,
          checkOutLocation: null,
          employee,
          branch: employee.branch,
          shift: employee.shift,
          events: [],
        });
      }
    }

    // Weekly offs are shift-calendar days, not punch records. The nightly marker
    // writes WEEK_OFF rows only after a day closes — and not at all for a day the
    // job missed — so derive them from each employee's shift for every past day in
    // the range that has no attendance row and is not a holiday / company leave.
    if (from && to && (showAll || status === "WEEK_OFF")) {
      const todayKeyForWeekOff = today.toISOString().slice(0, 10);
      const endKey = String(to).slice(0, 10) < todayKeyForWeekOff ? String(to).slice(0, 10) : todayKeyForWeekOff;
      let startKey = String(from).slice(0, 10);
      // Bound the fan-out (employees x days) for very wide custom ranges.
      const earliest = new Date(`${endKey}T00:00:00Z`);
      earliest.setUTCDate(earliest.getUTCDate() - 92);
      if (startKey < earliest.toISOString().slice(0, 10)) startKey = earliest.toISOString().slice(0, 10);

      const closedFor = (employee, key) =>
        holidayCalendar.some((item) => dateKey(item.date) === key && (!item.branchId || item.branchId === employee.branchId)) ||
        companyLeaveCalendar.some((item) => key >= dateKey(item.startDate) && key <= dateKey(item.endDate) && (!item.branchId || item.branchId === employee.branchId));

      for (const employee of holidayEmployees) {
        const workingDays = String(employee.shift?.workingDays || "")
          .split(",").map((day) => day.trim()).filter(Boolean).map(Number);
        if (!workingDays.length) continue; // No shift calendar, so no way to know the weekly off.
        const joinKey = employee.dateOfJoining ? dateKey(employee.dateOfJoining) : null;
        for (let cursor = new Date(`${startKey}T00:00:00Z`); dateKey(cursor) <= endKey; cursor.setUTCDate(cursor.getUTCDate() + 1)) {
          const key = dateKey(cursor);
          if (workingDays.includes(cursor.getUTCDay())) continue;
          if (joinKey && key < joinKey) continue;
          if (alreadyRecorded.has(`${employee.id}:${key}`)) continue;
          if (closedFor(employee, key)) continue; // Shown as a holiday instead.
          virtualWeekOff.push({
            id: `virtual-weekoff-${employee.id}-${key}`,
            organizationId,
            employeeId: employee.id,
            date: new Date(`${key}T00:00:00.000Z`),
            status: "WEEK_OFF",
            checkIn: null,
            checkOut: null,
            checkInLocation: null,
            checkOutLocation: null,
            employee,
            branch: employee.branch,
            shift: employee.shift,
            events: [],
          });
        }
      }
    }
  }

  const addAbsent = showAll || status === "ABSENT";
  const addHoliday = showAll || status === "HOLIDAY";
  const addWeekOff = showAll || status === "WEEK_OFF";
  const combined = (addAbsent ? [...records, ...virtualAbsent] : records)
    .concat(addHoliday ? virtualHoliday : [])
    .concat(addWeekOff ? virtualWeekOff : [])
    .map((row) => {
      const holiday = holidayByEmployeeDate.get(`${row.employeeId}:${dateKey(row.date)}`);
      if (!holiday) return presentAttendanceEmployeeImage(row);

      // A stale/missed-punch ABSENT row must not override a company holiday.
      // Keep genuine holiday work records and their punch details intact.
      const holidayAttendance = row.status === "ABSENT" && !row.checkIn && !row.checkOut
        ? { ...row, status: "HOLIDAY" }
        : row;
      return presentAttendanceEmployeeImage({
        ...holidayAttendance,
        holidayName: holiday.name,
        holidayType: holiday.type,
      });
    });
  if (fillBlankDays) {
    const blank = await employeeBlankDays({ organizationId, employeeId: oneEmployee, from, to, todayKey, listed: combined, canSeeLocation });
    combined.push(...blank.filter((row) => showAll || row.status === status).map(presentAttendanceEmployeeImage));
  }
  // The history response merges stored attendance with derived calendar rows.
  // Keep one row per employee/day, preferring the stored row because it appears
  // first and can contain the employee's actual punches.
  const uniqueByEmployeeDay = new Map();
  for (const row of combined) {
    const key = `${row.employeeId}:${dateKey(row.date)}`;
    if (!uniqueByEmployeeDay.has(key)) uniqueByEmployeeDay.set(key, row);
  }
  const uniqueRows = [...uniqueByEmployeeDay.values()];
  let visible = status === "ABSENT"
    ? uniqueRows.filter((row) => row.status === "ABSENT")
    : status === "HOLIDAY"
      ? uniqueRows.filter((row) => row.status === "HOLIDAY")
      : uniqueRows;
  visible.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
  // Leave types are attached before paging so the summary can tell CL from LOP.
  const onLeaveRows = visible.filter((row) => row.status === "ON_LEAVE" && !row.leaveType);
  if (onLeaveRows.length && typeof prisma.leaveRequest?.findMany === "function") {
    const attendanceKeys = new Set(onLeaveRows.map((row) => `${row.employeeId}:${dateKey(row.date)}`));
    const employeeIds = [...new Set(onLeaveRows.map((row) => row.employeeId))];
    const leaveRequests = await prisma.leaveRequest.findMany({
      where: {
        organizationId,
        employeeId: { in: employeeIds },
        status: "APPROVED",
        startDate: { lte: getTodayDateOnly(new Date(Math.max(...onLeaveRows.map((row) => new Date(row.date).getTime())))) },
        endDate: { gte: getTodayDateOnly(new Date(Math.min(...onLeaveRows.map((row) => new Date(row.date).getTime())))) },
      },
      select: {
        employeeId: true,
        leaveType: { select: { id: true, name: true, code: true, isPaid: true } },
        startDate: true,
        endDate: true,
        createdAt: true,
      },
      orderBy: { createdAt: "desc" },
    });
    const leaveTypeByAttendanceKey = new Map();
    for (const request of leaveRequests) {
      const startKey = dateKey(request.startDate);
      const endKey = dateKey(request.endDate);
      for (const key of attendanceKeys) {
        const separator = key.indexOf(":");
        const rowEmployeeId = key.slice(0, separator);
        const rowDate = key.slice(separator + 1);
        if (rowEmployeeId === request.employeeId && rowDate >= startKey && rowDate <= endKey && !leaveTypeByAttendanceKey.has(key)) {
          leaveTypeByAttendanceKey.set(key, request.leaveType);
        }
      }
    }
    visible = visible.map((row) => {
      if (row.status !== "ON_LEAVE" || row.leaveType) return row;
      const leaveType = leaveTypeByAttendanceKey.get(`${row.employeeId}:${dateKey(row.date)}`);
      return leaveType ? { ...row, leaveType } : row;
    });
  }
  const paged = await withApprovedShoots(organizationId, needsVirtualRows ? visible.slice(skip, skip + take) : visible);
  // Count only the virtual rows that were actually appended above.
  const combinedTotal = needsVirtualRows
    ? visible.length
    : total + (addAbsent ? virtualAbsent.length : 0) + (addHoliday ? virtualHoliday.length : 0) + (addWeekOff ? virtualWeekOff.length : 0);
  return {
    success: true,
    page: curPage,
    limit: take,
    total: combinedTotal,
    totalPages: Math.ceil(combinedTotal / take) || 1,
    ...(oneEmployee && showAll ? { summary: summarizeDays(visible) } : {}),
    records: canSeeLocation ? paged : paged.map(withoutPunchLocation),
  };
};

// ─────────────────────────────────────────────────────────────────────────────
// Offline Sync — Batch process locally-queued punches from device storage
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Accepts an array of offline punch events and processes each one in order.
 * Each punch has a `type` (CHECK_IN | CHECK_OUT | BREAK_START | BREAK_END | WFH_CHECK_IN)
 * and an original `timestamp` recorded on the device at punch time.
 *
 * Key behaviours:
 *  - Uses original device timestamp (not server time) so attendance records are accurate.
 *  - Skips already-processed punches gracefully (idempotent).
 *  - Returns per-item success/skip/error results so frontend can clear only synced items.
 *
 * @param {string} userId
 * @param {string} organizationId
 * @param {Array<{id: string, type: string, timestamp: string, latitude?: number, longitude?: number, accuracy?: number, wfhNote?: string}>} punches
 */
const syncOfflinePunches = async (userId, organizationId, punches) => {
  if (!Array.isArray(punches) || punches.length === 0) {
    return { success: true, synced: 0, skipped: 0, failed: 0, results: [] };
  }

  // Sort punches chronologically so punch-in always comes before punch-out
  const sorted = [...punches].sort(
    (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
  );

  const results = [];
  let synced = 0;
  let skipped = 0;
  let failed = 0;

  for (const punch of sorted) {
    const { id: localId, type, timestamp, latitude, longitude, accuracy, wfhNote, workMode, note, deviceId, locationLabel } = punch;

    try {
      const eventKey = durableClientEventId(organizationId, userId, localId);
      if (eventKey && prisma.attendanceEvent?.findFirst) {
        const already = await prisma.attendanceEvent.findFirst({
          where: { clientEventId: eventKey },
          select: { id: true },
        });
        if (already) {
          results.push({ localId, status: "SKIPPED", reason: "Duplicate event id" });
          skipped++;
          continue;
        }
      }

      let result;

      switch (type) {
        case "CHECK_IN":
          result = await checkIn({ userId, organizationId, latitude, longitude, accuracy, timestamp, workMode, note, deviceId, locationLabel, clientEventId: localId });
          break;

        case "WFH_CHECK_IN":
          result = await wfhCheckIn({ userId, organizationId, timestamp, wfhNote, deviceId });
          break;

        case "CHECK_OUT":
          result = await checkOut({ userId, organizationId, latitude, longitude, accuracy, timestamp, workMode, note, deviceId, locationLabel, clientEventId: localId });
          break;

        case "BREAK_START":
          result = await startBreak({ userId, organizationId, latitude, longitude, accuracy, timestamp });
          break;

        case "BREAK_END":
          result = await endBreak({ userId, organizationId, latitude, longitude, accuracy, timestamp });
          break;

        case "LUNCH_START":
          result = await startLunch({ userId, organizationId, latitude, longitude, accuracy, timestamp });
          break;

        case "LUNCH_END":
          result = await endLunch({ userId, organizationId, latitude, longitude, accuracy, timestamp });
          break;

        case "PAUSE_START":
          result = await startShiftPause({ userId, organizationId, latitude, longitude, accuracy, timestamp });
          break;

        case "PAUSE_END":
          result = await endShiftPause({ userId, organizationId, latitude, longitude, accuracy, timestamp });
          break;

        default:
          results.push({ localId, status: "FAILED", reason: `Unknown punch type: ${type}` });
          failed++;
          continue;
      }

      results.push({ localId, status: "SYNCED", serverResult: result });
      synced++;
    } catch (err) {
      // Already checked-in / already checked-out = considered "skipped" not "failed"
      const isAlreadyProcessed =
        err.statusCode === 400 &&
        (err.message.includes("Already punched in") || err.message.includes("Already punched out"));

      if (isAlreadyProcessed) {
        results.push({ localId, status: "SKIPPED", reason: err.message });
        skipped++;
      } else {
        results.push({ localId, status: "FAILED", reason: err.message, statusCode: err.statusCode || 500 });
        failed++;
      }
    }
  }

  return {
    success: true,
    message: `Sync complete: ${synced} synced, ${skipped} skipped (duplicates), ${failed} failed.`,
    synced,
    skipped,
    failed,
    results,
  };
};

/**
 * Exported for use by other services (leave, payroll, notification)
 */
module.exports = {
  checkIn,
  wfhCheckIn,
  checkOut,
  startBreak,
  endBreak,
  startLunch,
  endLunch,
  startShiftPause,
  endShiftPause,
  getBreakDetails,
  adminMarkAttendance,
  getTodayStatus,
  getDayOff,
  getLiveToday,
  getMyAttendance,
  getAllAttendance,
  getAttendanceHistory,
  getAttendanceSummary,
  getBranchSummary,
  getTodayDateOnly,
  getOrgTimezone,
  getOrgDateOnly,
  resolveShift,
  findOpenAttendance,
  getPolicy,
  getLateGraceMinutes,
  syncOfflinePunches,
};
