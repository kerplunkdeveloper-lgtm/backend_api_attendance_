const test = require("node:test");
const assert = require("node:assert/strict");
const { normalizeExitDocumentTemplates, presentExitDocumentTemplates } = require("../src/utils/exitDocumentTemplate");

test("exit document branding validates shared colors and keeps safe asset references", () => {
  const template = normalizeExitDocumentTemplates({
    branding: {
      primaryColor: "#123abc",
      backgroundColor: "#fefefe",
      signatureImageUrl: "s3://private-bucket/organizations/org-1/branding/signature.png",
      stampImageUrl: "javascript:alert(1)",
    },
    RELIEVING_LETTER: { paragraph1: "Custom {{employeeName}} content" },
  });

  assert.equal(template.branding.primaryColor, "#123abc");
  assert.equal(template.branding.backgroundColor, "#fefefe");
  assert.match(template.branding.signatureImageUrl, /^s3:\/\//);
  assert.equal(template.branding.stampImageUrl, "");
  assert.equal(template.RELIEVING_LETTER.paragraph1, "Custom {{employeeName}} content");
});

test("presented S3 image references use tenant-authorized file routes", () => {
  const presented = presentExitDocumentTemplates({ branding: {
    signatureImageUrl: "s3://private-bucket/organizations/org-1/branding/signature.png",
    stampImageUrl: "https://res.cloudinary.com/example/image/upload/stamp.png",
  } });

  assert.equal(presented.branding.signatureImageUrl, "/api/organization/exit-document-assets/signature-file");
  assert.equal(presented.branding.stampImageUrl, "https://res.cloudinary.com/example/image/upload/stamp.png");
  assert.equal(JSON.stringify(presented).includes("private-bucket"), false);
});

test("experience certificate keeps an editable body and closing label", () => {
  const template = normalizeExitDocumentTemplates({
    EXPERIENCE_LETTER: {
      body: "Service from {{joiningDate}} to {{lastWorkingDay}}.\n\nWe wish {{employeeName}} success.",
      closingLabel: "For {{companyName}} Board,",
    },
  });

  assert.match(template.EXPERIENCE_LETTER.body, /We wish \{\{employeeName\}\} success/);
  assert.equal(template.EXPERIENCE_LETTER.closingLabel, "For {{companyName}} Board,");
  assert.equal(template.EXPERIENCE_LETTER.signatorySubtitle, "{{companyName}}");
  assert.equal(normalizeExitDocumentTemplates({ EXPERIENCE_LETTER: { paragraph4: "" } }).EXPERIENCE_LETTER.paragraph4, "");
});

test("custom templates added in settings survive normalization for offboarding", () => {
  const template = normalizeExitDocumentTemplates({
    customTemplates: [{
      id: "CUSTOM_MA5R9X_ABC123",
      name: "Custom Service Letter",
      enabled: true,
      title: "Employment Confirmation",
      subtitle: "Official copy",
      body: "{{employeeName}} worked at {{companyName}}.",
      signatoryTitle: "HR Manager",
    }],
  });

  assert.deepEqual(template.customTemplates, [{
    id: "CUSTOM_MA5R9X_ABC123",
    name: "Custom Service Letter",
    enabled: true,
    title: "Employment Confirmation",
    subtitle: "Official copy",
    body: "{{employeeName}} worked at {{companyName}}.",
    signatoryTitle: "HR Manager",
  }]);
});
