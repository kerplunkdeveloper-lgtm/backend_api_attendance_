const test = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma } = require("./helpers/mockPrisma");

let storedHrAccess = {};
mockPrisma({
  organization: {
    findUnique: async () => ({ hrAccess: storedHrAccess }),
    update: async ({ data }) => {
      storedHrAccess = data.hrAccess;
      return { id: "org-1", hrAccess: storedHrAccess };
    },
  },
});

const orgService = require("../src/services/org.service");

test("saved experience paragraph 4 survives a fresh template read", async () => {
  const updatedParagraph = "Updated final paragraph for the experience certificate.";

  const saved = await orgService.updateExitDocumentTemplates("org-1", {
    EXPERIENCE_LETTER: { paragraph4: updatedParagraph },
  });
  const reopened = await orgService.getExitDocumentTemplates("org-1");

  assert.equal(saved.EXPERIENCE_LETTER.paragraph4, updatedParagraph);
  assert.equal(reopened.EXPERIENCE_LETTER.paragraph4, updatedParagraph);

  await orgService.updateExitDocumentTemplates("org-1", {
    EXPERIENCE_LETTER: { paragraph4: "" },
  });
  const reopenedWithBlankParagraph = await orgService.getExitDocumentTemplates("org-1");
  assert.equal(reopenedWithBlankParagraph.EXPERIENCE_LETTER.paragraph4, "");
});
