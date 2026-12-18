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

  assert.match(presented.branding.signatureImageUrl, /^\/api\/organization\/exit-document-assets\/signature-file\?v=[a-z0-9]+$/);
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
    addressTo: "NONE",
    subject: "",
    body: "{{employeeName}} worked at {{companyName}}.",
    closingLabel: "For {{companyName}}",
    signatoryTitle: "HR Manager",
  }]);
});

test("letterhead settings are clamped and old background templates become full-page letterheads", () => {
  const legacy = normalizeExitDocumentTemplates({ branding: { backgroundImageUrl: "https://res.cloudinary.com/example/image/upload/page.png" } });
  assert.equal(legacy.branding.letterheadMode, "FULL_PAGE");
  assert.equal(normalizeExitDocumentTemplates({}).branding.letterheadMode, "STANDARD");

  const template = normalizeExitDocumentTemplates({ branding: {
    letterheadMode: "HEADER_FOOTER",
    headerHeightMm: 500,
    footerHeightMm: "12",
    marginTopMm: -4,
    marginSideMm: "not a number",
    fontFamily: "Comic",
    showReference: false,
    showEmployeePhoto: "yes",
    headerImageUrl: "javascript:alert(1)",
    footerImageUrl: "s3://bucket/organizations/org-1/branding/footer.png",
  } });
  assert.equal(template.branding.letterheadMode, "HEADER_FOOTER");
  assert.equal(template.branding.headerHeightMm, 90);
  assert.equal(template.branding.footerHeightMm, 12);
  assert.equal(template.branding.marginTopMm, 6);
  assert.equal(template.branding.marginSideMm, 20);
  assert.equal(template.branding.fontFamily, "SANS");
  assert.equal(template.branding.showReference, false);
  assert.equal(template.branding.showEmployeePhoto, false);
  assert.equal(template.branding.headerImageUrl, "");

  const presented = presentExitDocumentTemplates(template);
  assert.match(presented.branding.footerImageUrl, /^\/api\/organization\/exit-document-assets\/footer-file\?v=/);
  assert.equal(JSON.stringify(presented).includes("s3://"), false);
});

test("letterhead content is trimmed, limited and defaults to showing the logo", () => {
  const empty = normalizeExitDocumentTemplates({});
  assert.equal(empty.branding.showLogo, true);
  assert.equal(empty.branding.tagline, "");
  const template = normalizeExitDocumentTemplates({ branding: {
    showLogo: false,
    tagline: "  Digital marketing agency  ",
    website: "www.example.com",
    registration: "GSTIN: 33ABCDE1234F1Z5 · CIN: U74999TN2020PTC000000".repeat(10),
  } });
  assert.equal(template.branding.showLogo, false);
  assert.equal(template.branding.tagline, "Digital marketing agency");
  assert.equal(template.branding.website, "www.example.com");
  assert.equal(template.branding.registration.length, 200);
});

test("replacing an uploaded image changes its presented URL", () => {
  const first = presentExitDocumentTemplates({ branding: { headerImageUrl: "s3://bucket/org/branding/a.png" } });
  const second = presentExitDocumentTemplates({ branding: { headerImageUrl: "s3://bucket/org/branding/b.png" } });
  assert.notEqual(first.branding.headerImageUrl, second.branding.headerImageUrl);
});

test("optional lines can be cleared but titles keep their standard wording", () => {
  const template = normalizeExitDocumentTemplates({
    FF_STATEMENT: { title: "", subtitle: "", acceptanceTitle: "" },
    RELIEVING_LETTER: { signatorySubtitle: "" },
    customTemplates: [{ id: "CUSTOM_A1", subtitle: "", addressTo: "EMPLOYEE", subject: "  NOC  " }],
  });
  assert.equal(template.FF_STATEMENT.title, "Full & Final Settlement Statement");
  assert.equal(template.FF_STATEMENT.subtitle, "");
  assert.equal(template.FF_STATEMENT.acceptanceTitle, "");
  assert.equal(template.FF_STATEMENT.paymentMode, "Bank NEFT / Direct Credit");
  assert.equal(template.RELIEVING_LETTER.signatorySubtitle, "");
  assert.equal(template.customTemplates[0].subtitle, "");
  assert.equal(template.customTemplates[0].addressTo, "EMPLOYEE");
  assert.equal(template.customTemplates[0].subject, "NOC");
});
