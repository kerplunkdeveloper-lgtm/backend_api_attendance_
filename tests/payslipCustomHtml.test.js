const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma } = require("./helpers/mockPrisma");

let saved;
mockPrisma({
  payslipTemplate: {
    findUnique: async () => null,
    upsert: async ({ create }) => (saved = create),
  },
});

const templates = require("../src/services/payslip-template.service");

describe("custom payslip HTML", () => {
  it("refuses a file that would show every employee the same payslip", async () => {
    await assert.rejects(
      templates.upsertOrganizationTemplate("org-1", { templateKey: "CUSTOM_HTML", customHtml: "<b>Gaurav {{netSalary}}</b>" }),
      (error) => error.statusCode === 400 && error.message.includes("{{employeeName}}"),
    );
  });

  it("saves a file with per-employee fields, and leaves other layouts alone", async () => {
    await templates.upsertOrganizationTemplate("org-1", { templateKey: "CUSTOM_HTML", customHtml: "{{ employeeName }} {{netSalary}}" });
    assert.equal(saved.templateKey, "CUSTOM_HTML");
    await templates.upsertOrganizationTemplate("org-1", { templateKey: "MINIMALIST" });
    assert.equal(saved.templateKey, "MINIMALIST");
  });
});
