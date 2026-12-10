const test = require("node:test");
const assert = require("node:assert/strict");
const { getExitOutcome } = require("../src/utils/exitOutcome");

test("resignation settlement closes as relieved, not terminated", () => {
  assert.deepEqual(getExitOutcome("RESIGNATION"), {
    exitStatus: "SETTLED",
    employeeStatus: "INACTIVE",
    label: "RELIEVED",
  });
});

test("only an explicit termination closes as terminated", () => {
  assert.deepEqual(getExitOutcome("TERMINATION"), {
    exitStatus: "TERMINATED",
    employeeStatus: "TERMINATED",
    label: "TERMINATED",
  });
});

test("retirement and mutual separation close as separated", () => {
  assert.equal(getExitOutcome("RETIREMENT").label, "SEPARATED");
  assert.equal(getExitOutcome("MUTUAL_SEPARATION").label, "SEPARATED");
});
