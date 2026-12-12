const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma, stubSideEffects } = require("./helpers/mockPrisma");

let currentExit = null;

stubSideEffects();
mockPrisma({ employeeExit: { findFirst: async () => currentExit } });

const offboardingService = require("../src/services/offboarding.service");

const exitFor = (organization) => ({
  id: "exit-1",
  organizationId: "org-1",
  exitType: "RESIGNATION",
  status: "COMPLETED",
  resignationDate: new Date("2026-10-01T00:00:00Z"),
  reason: null,
  organization: { id: "org-1", name: "KerplunkMedia", address: null, hrAccess: null, ...organization },
  employee: { id: "emp-1", firstName: "Priya", lastName: null, employeeCode: "E1", dateOfJoining: new Date("2024-01-01T00:00:00Z"), department: null, branch: null, user: null },
  clearances: [],
  finalSettlement: null,
});

describe("exit document company logo", () => {
  it("uses the private logo route when the logo was uploaded to S3 (no logoUrl, only a storage key)", async () => {
    currentExit = exitFor({ logoUrl: null, logoStorageKey: "org-1/branding/logo.png" });
    const data = await offboardingService.getExitDocumentData("org-1", "exit-1", "RELIEVING_LETTER");
    assert.equal(data.organization.logoUrl, "/api/organization/logo-file");
  });

  it("keeps a hosted logo URL as is", async () => {
    currentExit = exitFor({ logoUrl: "https://cdn.example.com/logo.png", logoStorageKey: null });
    const data = await offboardingService.getExitDocumentData("org-1", "exit-1", "RELIEVING_LETTER");
    assert.equal(data.organization.logoUrl, "https://cdn.example.com/logo.png");
  });

  it("has no logo when none was uploaded", async () => {
    currentExit = exitFor({ logoUrl: null, logoStorageKey: null });
    const data = await offboardingService.getExitDocumentData("org-1", "exit-1", "RELIEVING_LETTER");
    assert.equal(data.organization.logoUrl, null);
  });
});
