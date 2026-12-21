const test = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma } = require("./helpers/mockPrisma");

// Permissions are scheduled on the India calendar day (see PERMISSION_TIMEZONE in the service). Building "today"
// from the UTC date made these tests fail every day between 18:30 and 24:00 UTC, when the two dates differ.
const indiaDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const today = new Date(`${indiaDay}T00:00:00.000Z`);
let request;
let updateData;
let attendanceToday = null;

mockPrisma({
  organization: {
    findUnique: async () => ({ timezone: "UTC" }),
  },
  employee: {
    findFirst: async () => ({ id: "emp-1", userId: "user-1", branchId: "branch-1", user: { role: "EMPLOYEE" } }),
  },
  attendance: {
    findUnique: async () => attendanceToday,
  },
  branch: {
    findMany: async () => [{ id: "branch-1", name: "HQ", latitude: 11.94, longitude: 79.80, radiusMeters: 200 }],
  },
  permissionRequest: {
    findFirst: async ({ where }) => {
      if (where.id === "permission-1") return request;
      return null;
    },
    update: async ({ data }) => {
      updateData = data;
      request = { ...request, ...data };
      return request;
    },
  },
});

const permissionService = require("../src/services/permission.service");

test("permission start rejects a location outside the office geofence", async () => {
  request = { id: "permission-1", organizationId: "org-1", employeeId: "emp-1", date: today, status: "APPROVED", startedAt: null, endedAt: null };
  await assert.rejects(
    () => permissionService.startSession("org-1", "user-1", "permission-1", { latitude: 12.1, longitude: 79.8 }),
    (error) => error.statusCode === 403 && error.code === "OUTSIDE_OFFICE",
  );
});

test("permission start and end capture time and office location", async () => {
  request = { id: "permission-1", organizationId: "org-1", employeeId: "emp-1", date: today, status: "APPROVED", startedAt: null, endedAt: null };
  await permissionService.startSession("org-1", "user-1", "permission-1", { latitude: 11.9401, longitude: 79.8001, locationLabel: "HQ" });
  assert.ok(updateData.startedAt);
  assert.equal(updateData.startLocation, "HQ");

  // Keep the test deterministic without waiting for the wall clock to tick.
  request.startedAt = new Date(Date.now() - 60_000);
  await permissionService.endSession("org-1", "user-1", "permission-1", { latitude: 11.9401, longitude: 79.8001, locationLabel: "HQ" });
  assert.ok(updateData.endedAt);
  assert.equal(updateData.endLocation, "HQ");
});

test("permission start and end work from home without the office geofence", async () => {
  attendanceToday = { status: "WORK_FROM_HOME", wfhNote: "WORK_FROM_HOME: Alapakkam", checkIn: new Date(), checkOut: null };
  request = { id: "permission-1", organizationId: "org-1", employeeId: "emp-1", date: today, status: "APPROVED", startedAt: null, endedAt: null };
  // 46 km from the office and no coordinates at all: both must be accepted while working from home.
  await permissionService.startSession("org-1", "user-1", "permission-1", { latitude: 13.0, longitude: 80.2 });
  assert.ok(updateData.startedAt);
  assert.equal(updateData.startLocation, "Work from home");

  request.startedAt = new Date(Date.now() - 60_000);
  await permissionService.endSession("org-1", "user-1", "permission-1", {});
  assert.ok(updateData.endedAt);
  assert.equal(updateData.endLatitude, null);
  attendanceToday = null;
});

test("an office punch-in still needs the geofence for permission", async () => {
  attendanceToday = { status: "PRESENT", wfhNote: null, checkIn: new Date(), checkOut: null };
  request = { id: "permission-1", organizationId: "org-1", employeeId: "emp-1", date: today, status: "APPROVED", startedAt: null, endedAt: null };
  await assert.rejects(
    () => permissionService.startSession("org-1", "user-1", "permission-1", { latitude: 13.0, longitude: 80.2 }),
    (error) => error.statusCode === 403,
  );
  attendanceToday = null;
});
