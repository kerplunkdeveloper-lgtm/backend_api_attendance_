const test = require("node:test");
const assert = require("node:assert/strict");

const state = { weeklyOffDays: "0", shift: null };
const databasePath = require.resolve("../src/config/database");
require.cache[databasePath] = {
  id: databasePath,
  filename: databasePath,
  loaded: true,
  exports: {
    attendancePolicy: { findUnique: async () => ({ weeklyOffDays: state.weeklyOffDays }) },
    shift: { findFirst: async () => state.shift },
  },
};

const { offerWorkingHours } = require("../src/utils/offerWorkingHours");

test("offer hours follow the organization's weekly off policy when no shift is assigned", async () => {
  state.weeklyOffDays = "0";
  state.shift = null;
  assert.equal(await offerWorkingHours("org-1"), "09:00 AM - 06:00 PM (Monday to Saturday)");
});

test("candidate shift hours and days override the organization fallback", async () => {
  state.weeklyOffDays = "0";
  state.shift = { startTime: "10:30", endTime: "19:15", workingDays: "1,2,3,4,5" };
  assert.equal(await offerWorkingHours("org-1", { shiftId: "shift-1" }), "10:30 AM - 07:15 PM (Monday to Friday)");
});
