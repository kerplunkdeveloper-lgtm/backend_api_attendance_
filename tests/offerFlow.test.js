const test = require("node:test");
const assert = require("node:assert/strict");
const { PDFDocument } = require("pdf-lib");

// An in-memory organization stands in for the database; a 1x1 PNG stands in for stored letterhead images.
const store = { hrAccess: {} };
const databasePath = require.resolve("../src/config/database");
require.cache[databasePath] = {
  id: databasePath, filename: databasePath, loaded: true,
  exports: { organization: {
    findUnique: async () => ({ hrAccess: store.hrAccess, name: "Kerplunk Media", address: "Chennai", logoUrl: null }),
    update: async ({ data }) => { store.hrAccess = data.hrAccess; return {}; },
  } },
};
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
require("../src/config/s3").getFileContent = async () => ({ buffer: PNG });

const templates = require("../src/services/offer-template.service");
const emailService = require("../src/services/email.service");
const { normalizeOfferLetterTemplate } = require("../src/utils/offerLetterTemplate");
const { generateOfferLetterPdf } = require("../src/services/offer-letter-pdf.service");

const sent = [];
emailService.sendEmail = async (message) => { sent.push(message); return { success: true }; };

/** Builds the offer snapshot exactly as onboarding does when an offer is created or sent. */
const snapshot = (candidate) => {
  const offerTemplate = normalizeOfferLetterTemplate(store.hrAccess.OFFER_LETTER_TEMPLATE);
  return JSON.parse(JSON.stringify({
    organizationId: "org-1", referenceNo: "WP-OFF-2026-1234", issuedDate: "2026-12-18",
    candidateName: candidate.name, email: "c@example.com", designation: candidate.designation, department: "Design", branch: "Chennai",
    expectedJoinDate: "2027-01-10", organizationName: "Kerplunk Media", companyAddress: "Chennai",
    compensation: { ctcAnnual: 960000, grossMonthly: 80000, basicMonthly: 40000, hraMonthly: 24000, specialAllowanceMonthly: 16000 },
    terms: { probationMonths: 3, noticePeriodDays: 30, workingHours: "9 AM to 6 PM" },
    template: offerTemplate, templateVersion: offerTemplate.version,
  }));
};
const pagesOf = async (pdf) => (await PDFDocument.load(pdf)).getPageCount();
const sendOffer = async (offer) => {
  sent.length = 0;
  await emailService.sendOfferLetterEmail("c@example.com", offer.candidateName, { designation: offer.designation, department: "Design", expectedJoinDate: offer.expectedJoinDate, salary: 80000, offerUrl: "https://app.example/portal/x", companyName: "Kerplunk Media", offerLetterData: offer });
  assert.equal(sent.length, 1, "one email is sent");
  const attachment = sent[0].attachments[0];
  assert.match(attachment.name, /^Offer_Letter_.*\.pdf$/);
  return Buffer.from(attachment.content, "base64");
};

test("a company that never touched templates still sends the standard offer letter", async () => {
  store.hrAccess = {};
  const pdf = await sendOffer(snapshot({ name: "Priya Raman", designation: "Designer" }));
  assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
  assert.equal(await pagesOf(pdf), 1);
});

test("a new custom template made default is what the next offer email attaches", async () => {
  store.hrAccess = {};
  const created = await templates.create("org-1", { name: "Full offer with annexure" });
  const long = "The company will have sole ownership rights to all intellectual property created during your association with us. ".repeat(5);
  await templates.update("org-1", created.id, {
    name: "Full offer with annexure",
    template: {
      layout: "CUSTOM", title: "Offer Letter", showDate: true, standardHeader: false, acceptanceEnabled: true, showCompanyUnderSignature: true,
      signatoryName: "Aswathkumar M", signatoryTitle: "Managing Partner", footerPages: "LAST", headerPages: "ALL",
      blocks: [
        { type: "paragraph", text: "Dear {{candidateName}}, we offer you {{designation}} on Rs {{annualCtcNumber}}." },
        { type: "pagebreak" },
        { type: "heading", text: "ANNEXURE" },
        ...Array.from({ length: 6 }, () => ({ type: "paragraph", text: long })),
        { type: "bullet", text: "Either party may end this employment with one month's notice." },
      ],
    },
  });
  // Until it is the default, offers still use the previous default.
  const before = await sendOffer(snapshot({ name: "Priya Raman", designation: "Designer" }));
  assert.equal(await pagesOf(before), 1);

  await templates.setDefault("org-1", created.id);
  const after = await sendOffer(snapshot({ name: "Priya Raman", designation: "Designer" }));
  assert.equal(await pagesOf(after) >= 2, true, "the custom letter has a page break and an annexure");
});

test("the offer made from a snapshot stays the same after the template changes", async () => {
  store.hrAccess = {};
  const created = await templates.create("org-1", { name: "Short" });
  await templates.update("org-1", created.id, { template: { layout: "CUSTOM", standardHeader: false, blocks: [{ type: "paragraph", text: "Original wording for {{candidateName}}" }] } });
  await templates.setDefault("org-1", created.id);
  const offer = snapshot({ name: "Priya Raman", designation: "Designer" });
  const first = await generateOfferLetterPdf({ offer, companyName: "Kerplunk Media" });

  // The company later rewrites the template and adds a long annexure. The saved offer is unchanged.
  await templates.update("org-1", created.id, { template: { layout: "CUSTOM", standardHeader: false, blocks: Array.from({ length: 40 }, () => ({ type: "paragraph", text: "Rewritten. ".repeat(80) })) } });
  const again = await generateOfferLetterPdf({ offer, companyName: "Kerplunk Media" });
  assert.equal(await pagesOf(first), await pagesOf(again));
  assert.equal(await pagesOf(again), 1);
});

test("letterhead layers stored with a template are used when the offer is sent", async () => {
  store.hrAccess = { OFFER_LETTER_TEMPLATES: { defaultId: "main", items: [{ id: "main", name: "Main", template: {
    layout: "CUSTOM", standardHeader: false, blocks: [{ type: "paragraph", text: "Hello {{candidateName}}" }],
    headerImageUrl: "s3://bucket/org-1/branding/header.png", footerImageUrl: "s3://bucket/org-1/branding/footer.png", backgroundImageUrl: "s3://bucket/org-1/branding/bg.png",
  } }] }, OFFER_LETTER_TEMPLATE: { layout: "CUSTOM", standardHeader: false, blocks: [{ type: "paragraph", text: "Hello {{candidateName}}" }], headerImageUrl: "s3://bucket/org-1/branding/header.png", footerImageUrl: "s3://bucket/org-1/branding/footer.png", backgroundImageUrl: "s3://bucket/org-1/branding/bg.png" } };
  const plain = await generateOfferLetterPdf({ offer: { ...snapshot({ name: "A", designation: "B" }), template: normalizeOfferLetterTemplate({ layout: "CUSTOM", standardHeader: false, blocks: [{ type: "paragraph", text: "Hello" }] }) }, companyName: "Kerplunk Media" });
  const withArt = await sendOffer(snapshot({ name: "Priya Raman", designation: "Designer" }));
  assert.equal(withArt.length > plain.length, true, "images are embedded in the attached PDF");
});

test("deleting a template is blocked while it is the default, and the default always exists for offers", async () => {
  store.hrAccess = {};
  const created = await templates.create("org-1", { name: "Second" });
  await templates.setDefault("org-1", created.id);
  await assert.rejects(() => templates.remove("org-1", created.id), /another template as the default/i);
  const afterSwitch = await templates.setDefault("org-1", "default");
  const removed = await templates.remove("org-1", created.id);
  assert.deepEqual(removed.items.map((item) => item.id), ["default"]);
  assert.equal(afterSwitch.defaultId, "default");
  assert.ok(store.hrAccess.OFFER_LETTER_TEMPLATE, "the legacy key offers read is always present");
});
