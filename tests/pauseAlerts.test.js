const test = require("node:test");
const assert = require("node:assert/strict");
const { pauseOverdueMinutes, overdueStage } = require("../src/utils/pauseAlerts");

const at = (minutes) => new Date(Date.UTC(2026, 0, 5, 10, minutes));

test("overdue starts when the day's remaining allowance is used up", () => {
  assert.equal(pauseOverdueMinutes({ startedAt: at(0), now: at(28), allowanceMinutes: 30 }), -2);
  assert.equal(pauseOverdueMinutes({ startedAt: at(0), now: at(15), allowanceMinutes: 30, usedMinutes: 20 }), 5);
  assert.equal(pauseOverdueMinutes({ startedAt: at(0), now: at(5), allowanceMinutes: 30, usedMinutes: 45 }), 5);
});

test("stages repeat on the interval and stop at the maximum", () => {
  const stage = (overdueMinutes) => overdueStage({ overdueMinutes, repeatMinutes: 5, maxReminders: 3 });
  assert.equal(stage(-1), null);
  assert.equal(stage(0), 0);
  assert.equal(stage(4.9), 0);
  assert.equal(stage(5), 1);
  assert.equal(stage(60), 3);
});
