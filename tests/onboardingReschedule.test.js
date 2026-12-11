const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma, stubSideEffects, installModule } = require("./helpers/mockPrisma");

stubSideEffects();

let candidate;
let updates;
let emails;
let failEmail = false;

installModule(require.resolve("../src/services/email.service"), {
  sendJoiningRescheduledEmail: async (...args) => { if (failEmail) throw new Error("smtp down"); emails.push(args); return { success: true }; },
});

mockPrisma({
  onboardingCandidate: {
    findFirst: async () => candidate,
    update: async ({ data }) => {
      updates.push(data);
      candidate = { ...candidate, ...data };
      return candidate;
    },
  },
});

const onboardingService = require("../src/services/onboarding.service");

const dayFromNow = (days) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

beforeEach(() => {
  updates = [];
  emails = [];
  failEmail = false;
  candidate = {
    id: "c1", organizationId: "org-1", token: "tok", status: "PRE_JOINING", email: "asha@example.com",
    firstName: "Asha", lastName: "Rao", designation: "Designer", expectedJoinDate: new Date("2026-12-11"),
    adminNotes: null, offerLetterData: null, organization: { name: "Acme", logoUrl: null },
  };
});

describe("rescheduling a joining date", () => {
  it("moves the date, records why, and emails the candidate", async () => {
    const date = dayFromNow(10);
    await onboardingService.rescheduleJoining("org-1", "c1", "hr-1", { joiningDate: date, reason: "Notice period" });
    assert.equal(updates[0].status, "JOINING_RESCHEDULED");
    assert.equal(updates[0].joiningRescheduleReason, "Notice period");
    assert.equal(updates[0].expectedJoinDate.toISOString().slice(0, 10), date);
    assert.equal(emails.length, 1);
    assert.equal(emails[0][0], "asha@example.com");
    assert.equal(emails[0][2].companyName, "Acme");
    assert.equal(emails[0][2].newDate.toISOString().slice(0, 10), date);
  });

  it("rejects a date in the past and sends nothing", async () => {
    await assert.rejects(
      onboardingService.rescheduleJoining("org-1", "c1", "hr-1", { joiningDate: dayFromNow(-3), reason: "x" }),
      /cannot be in the past/,
    );
    assert.equal(updates.length, 0);
    assert.equal(emails.length, 0);
  });

  it("requires a reason", async () => {
    await assert.rejects(
      onboardingService.rescheduleJoining("org-1", "c1", "hr-1", { joiningDate: dayFromNow(5), reason: "  " }),
      /reason is required/,
    );
  });

  it("still saves the new date when the email fails", async () => {
    failEmail = true;
    await onboardingService.rescheduleJoining("org-1", "c1", "hr-1", { joiningDate: dayFromNow(4), reason: "Travel" });
    assert.equal(updates.length, 1);
  });
});
