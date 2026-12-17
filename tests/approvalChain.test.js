const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { assertCanReview, assertCanReviewLeave, visibleToReviewer, visibleToLeaveReviewer } = require("../src/utils/approvalChain");

describe("approval chain", () => {
  it("lets HR or an admin approve an employee's request", () => {
    assert.doesNotThrow(() => assertCanReview("EMPLOYEE", "MANAGER"));
    assert.doesNotThrow(() => assertCanReview("EMPLOYEE", "COMPANY_ADMIN"));
  });

  it("requires an admin for requests raised by HR or admins", () => {
    assert.throws(() => assertCanReview("MANAGER", "MANAGER"), (e) => e.statusCode === 403);
    assert.throws(() => assertCanReview("COMPANY_ADMIN", "MANAGER"), (e) => e.statusCode === 403);
    assert.doesNotThrow(() => assertCanReview("MANAGER", "COMPANY_ADMIN"));
    assert.doesNotThrow(() => assertCanReview("MANAGER", "SUPER_ADMIN"));
  });

  it("hides HR/admin requests from HR reviewers but not from admins", () => {
    assert.deepEqual(visibleToReviewer("COMPANY_ADMIN"), {});
    assert.deepEqual(visibleToReviewer("MANAGER"), { employee: { user: { is: { role: "EMPLOYEE" } } } });
  });

  it("routes Finance / Payroll Admin leave requests to HR and admins", () => {
    assert.deepEqual(visibleToLeaveReviewer("HR"), {
      employee: { user: { is: { role: { in: ["EMPLOYEE", "HR", "FINANCE_PAYROLL_ADMIN"] } } } },
    });
    assert.deepEqual(visibleToLeaveReviewer("COMPANY_ADMIN"), {});
    assert.doesNotThrow(() => assertCanReviewLeave("FINANCE_PAYROLL_ADMIN", "HR"));
    assert.doesNotThrow(() => assertCanReviewLeave("FINANCE_PAYROLL_ADMIN", "COMPANY_ADMIN"));
    assert.throws(() => assertCanReviewLeave("FINANCE_PAYROLL_ADMIN", "MANAGER"), (e) => e.statusCode === 403);
  });

  it("allows HR leave requests to be reviewed by HR while keeping other privileged roles admin-only", () => {
    assert.doesNotThrow(() => assertCanReviewLeave("HR", "HR"));
    assert.throws(() => assertCanReviewLeave("MANAGER", "HR"), (e) => e.statusCode === 403);
  });
});
