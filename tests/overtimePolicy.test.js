const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { isAfterShiftEnd, resolveEligibleOvertimeStart } = require("../src/utils/overtimePolicy");

describe("shift overtime eligibility policy", () => {
  const dayShift = { startTime: "09:00", endTime: "18:00" };

  it("defaults OT eligibility to one hour after shift end", () => {
    assert.equal(resolveEligibleOvertimeStart(dayShift), "19:00");
  });

  it("uses a configured shift OT start when it is after shift end", () => {
    assert.equal(resolveEligibleOvertimeStart({ ...dayShift, overtimeStartTime: "19:30" }), "19:30");
  });

  it("rejects a configured time before or at the shift end", () => {
    assert.equal(resolveEligibleOvertimeStart({ ...dayShift, overtimeStartTime: "17:30" }), null);
    assert.equal(isAfterShiftEnd(dayShift, "18:00"), false);
  });

  it("supports an overnight shift and a next-morning OT start", () => {
    const nightShift = { startTime: "21:00", endTime: "06:00" };
    assert.equal(resolveEligibleOvertimeStart(nightShift), "07:00");
    assert.equal(isAfterShiftEnd(nightShift, "07:00"), true);
    assert.equal(isAfterShiftEnd(nightShift, "05:00"), false);
  });

  it("does not offer fixed-clock OT for flexible-punch shifts", () => {
    assert.equal(resolveEligibleOvertimeStart({ ...dayShift, flexiblePunching: true }), null);
  });
});
