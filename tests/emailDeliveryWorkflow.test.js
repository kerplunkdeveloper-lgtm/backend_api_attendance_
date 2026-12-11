const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma, installModule } = require("./helpers/mockPrisma");

const deliveryError = require("../src/utils/emailDeliveryError");

describe("email delivery failures", () => {
  it("preserves Resend rate limits and retry timing", () => {
    const error = deliveryError({ success: false, statusCode: 429, retryAfter: 60 });
    assert.equal(error.statusCode, 429);
    assert.equal(error.code, "EMAIL_PROVIDER_RATE_LIMITED");
    assert.equal(error.retryAfter, 60);
  });

  it("maps other provider failures to a gateway error", () => {
    const error = deliveryError({ success: false, error: "Unauthorized" }, "Email failed");
    assert.equal(error.statusCode, 502);
    assert.match(error.message, /Unauthorized/);
  });
});

describe("retrying employee credentials", () => {
  let deliveryResult;
  let events;
  let service;

  const employee = {
    id: "emp-1",
    organizationId: "org-1",
    firstName: "Asha",
    lastName: "Rao",
    employeeCode: "WP001",
    status: "ACTIVE",
    user: {
      id: "user-1",
      email: "asha@example.com",
      role: "EMPLOYEE",
      isActive: true,
      mustChangePassword: true,
    },
    organization: { name: "Clocked", logoUrl: null },
  };

  const prisma = {
    employee: { findFirst: async () => employee },
    async $transaction(work) {
      return work({
        user: { update: async () => events.push("password-updated") },
        refreshToken: { deleteMany: async () => events.push("sessions-cleared") },
        employeeInvite: {
          findFirst: async () => null,
          create: async () => events.push("invite-updated"),
        },
      });
    },
  };

  const loadService = () => {
    installModule(require.resolve("../src/services/email.service"), {
      sendEmployeeWelcomeEmail: async () => {
        events.push("email-sent");
        return deliveryResult;
      },
    });
    mockPrisma(prisma);
    delete require.cache[require.resolve("../src/services/employee.service")];
    service = require("../src/services/employee.service");
  };

  it("leaves the current password unchanged when Resend rejects the retry", async () => {
    events = [];
    deliveryResult = { success: false, statusCode: 429, retryAfter: 60 };
    loadService();

    await assert.rejects(
      service.resendEmployeeInvite("org-1", "admin-1", "emp-1"),
      (error) => error.statusCode === 429 && error.retryAfter === 60,
    );
    assert.deepEqual(events, ["email-sent"]);
  });

  it("changes credentials only after Resend accepts the retry", async () => {
    events = [];
    deliveryResult = { success: true, provider: "RESEND", id: "email-1" };
    loadService();

    const result = await service.resendEmployeeInvite("org-1", "admin-1", "emp-1");
    assert.equal(result.success, true);
    assert.deepEqual(events, ["email-sent", "password-updated", "sessions-cleared", "invite-updated"]);
  });
});

describe("resending onboarding invitations", () => {
  let deliveryResult;
  let service;
  const candidate = {
    id: "candidate-1",
    organizationId: "org-1",
    token: "portal-token",
    status: "INVITED",
    revokedAt: null,
    expiresAt: new Date(Date.now() + 86400000),
    email: "new.joiner@example.com",
    firstName: "New",
    lastName: "Joiner",
    designation: "Analyst",
    expectedJoinDate: new Date("2027-01-15T00:00:00.000Z"),
    organization: { name: "Clocked", logoUrl: null },
  };
  const prisma = {
    onboardingCandidate: {
      findFirst: async () => candidate,
      update: async ({ data }) => ({ ...candidate, ...data }),
    },
  };

  const loadService = () => {
    installModule(require.resolve("../src/services/email.service"), {
      sendOnboardingInviteEmail: async () => deliveryResult,
    });
    mockPrisma(prisma);
    delete require.cache[require.resolve("../src/services/onboarding.service")];
    service = require("../src/services/onboarding.service");
  };

  it("returns a retryable 429 when the provider is throttling", async () => {
    deliveryResult = { success: false, statusCode: 429, retryAfter: 60 };
    loadService();
    await assert.rejects(
      service.resendJoinerInvite("org-1", "candidate-1"),
      (error) => error.statusCode === 429 && error.retryAfter === 60,
    );
  });

  it("resends the existing valid portal token after provider acceptance", async () => {
    deliveryResult = { success: true, provider: "RESEND", id: "email-2" };
    loadService();
    const result = await service.resendJoinerInvite("org-1", "candidate-1");
    assert.equal(result.emailDelivery.success, true);
    assert.match(result.onboardingUrl, /portal-token$/);
  });
});
