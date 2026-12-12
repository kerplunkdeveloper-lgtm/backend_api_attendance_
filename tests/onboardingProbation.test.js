const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma, stubSideEffects, installModule } = require("./helpers/mockPrisma");

stubSideEffects();
installModule(require.resolve("../src/services/announcement.service"), {
  createNewJoiner: async () => ({}),
});
installModule(require.resolve("../src/services/entitlement.service"), {
  assertSeatAvailable: async () => true,
});

let employeeCreate;
let employeeUpdate;
let existingUser;
let policyReadCount;
const candidate = {
  id: "candidate-1",
  organizationId: "org-1",
  status: "JOINING_CONFIRMED",
  firstName: "Ravi",
  lastName: "Kumar",
  email: "ravi@example.test",
  phone: "+919876543210",
  expectedJoinDate: new Date("2026-02-28T00:00:00.000Z"),
  // Activation refuses a candidate with no salary, so the fixture needs one.
  proposedGrossMonthly: 50000,
  organization: { id: "org-1", name: "WorkPulse Test" },
  branch: { id: "branch-1", name: "Puducherry" },
  department: { id: "dept-1", name: "Engineering" },
  documents: [],
};

mockPrisma({
  onboardingCandidate: {
    findFirst: async () => candidate,
  },
  user: { findUnique: async () => existingUser },
  attendancePolicy: {
    findUnique: async () => {
      policyReadCount += 1;
      return { probationMonths: 4 };
    },
  },
  async $transaction(run) {
    return run({
      user: { create: async ({ data }) => ({ id: "user-1", ...data }) },
      employee: {
        create: async ({ data }) => {
          employeeCreate = data;
          return { id: "employee-1", ...data };
        },
        update: async ({ data }) => {
          employeeUpdate = data;
          return { id: "employee-existing", ...data };
        },
      },
      salaryStructure: { create: async ({ data }) => data },
      onboardingCandidate: {
        update: async ({ data }) => ({ ...candidate, ...data }),
      },
    });
  },
});

const onboardingService = require("../src/services/onboarding.service");

describe("probation onboarding", () => {
  it("starts an activated new joiner on probation with the confirmed joining date", async () => {
    employeeCreate = null;
    employeeUpdate = null;
    existingUser = null;
    policyReadCount = 0;
    const result = await onboardingService.adminApproveAndActivate(
      "org-1",
      "candidate-1",
      "admin-1",
      { employeeCode: "KM093", initialPassword: "Temp#1234", actualJoiningDate: "2026-02-28" },
    );

    assert.equal(employeeCreate.status, "PROBATION");
    assert.equal(employeeCreate.dateOfJoining.toISOString(), "2026-02-28T00:00:00.000Z");
    assert.equal(result.employee.status, "PROBATION");
    assert.equal(result.candidate.status, "ACTIVATED");
    assert.equal(policyReadCount, 1);
  });

  it("puts an account created during offer acceptance on probation when joined", async () => {
    employeeCreate = null;
    employeeUpdate = null;
    existingUser = {
      id: "user-existing",
      role: "EMPLOYEE",
      employee: { id: "employee-existing", salaryStructure: { id: "salary-1" } },
    };
    policyReadCount = 0;
    const result = await onboardingService.adminApproveAndActivate(
      "org-1",
      "candidate-1",
      "admin-1",
      { employeeCode: "KM094", actualJoiningDate: "2026-02-28" },
    );

    assert.equal(employeeCreate, null);
    assert.equal(employeeUpdate.status, "PROBATION");
    assert.equal(employeeUpdate.dateOfJoining.toISOString(), "2026-02-28T00:00:00.000Z");
    assert.equal(result.employee.status, "PROBATION");
    assert.equal(result.temporaryPassword, null);
  });
});
