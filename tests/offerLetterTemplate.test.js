const test = require("node:test");
const assert = require("node:assert/strict");
const { PDFDocument } = require("pdf-lib");
const {
  normalizeOfferLetterTemplate,
  normalizeOfferCollection,
  presentOfferLetterTemplate,
  referencedAssets,
} = require("../src/utils/offerLetterTemplate");
const { generateOfferLetterPdf } = require("../src/services/offer-letter-pdf.service");

const offer = (template) => ({
  organizationId: "org-1",
  referenceNo: "WP-OFF-TEST",
  issuedDate: "2026-12-18",
  candidateName: "Priya Raman",
  designation: "Designer",
  department: "Design",
  branch: "Chennai",
  expectedJoinDate: "2027-01-10",
  compensation: { ctcAnnual: 960000, grossMonthly: 80000 },
  terms: { probationMonths: 3, workingHours: "9 AM to 6 PM" },
  template,
});

test("a template saved before content blocks and letterhead layers still means the standard letter", () => {
  const legacy = normalizeOfferLetterTemplate({ title: "OFFER", greeting: "Dear {{candidateName}},", introduction: "Hello", terms: ["One."], primaryColor: "#112233" });
  assert.equal(legacy.layout, "STANDARD");
  assert.equal(legacy.includeDetailsTable, true);
  assert.equal(legacy.standardHeader, true);
  assert.deepEqual(legacy.blocks, []);
  assert.equal(legacy.footerPages, "ALL");
});

test("content blocks are validated, trimmed and capped", () => {
  const template = normalizeOfferLetterTemplate({
    layout: "CUSTOM",
    blocks: [
      { id: "a", type: "heading", text: "ANNEXURE" },
      { id: "a", type: "paragraph", text: "Duplicate id" },
      { type: "bullet", text: "   " },
      { type: "pagebreak", text: "ignored" },
      { type: "weird", text: "Falls back to a paragraph" },
      ...Array.from({ length: 200 }, (_, i) => ({ type: "paragraph", text: `Line ${i}` })),
    ],
  });
  assert.equal(template.layout, "CUSTOM");
  assert.equal(template.includeDetailsTable, false);
  assert.equal(template.blocks.length <= 80, true);
  assert.equal(new Set(template.blocks.map((block) => block.id)).size, template.blocks.length);
  assert.equal(template.blocks.find((block) => block.type === "pagebreak").text, "");
  assert.equal(template.blocks.some((block) => !block.text.trim() && !["pagebreak", "spacer"].includes(block.type)), false);
});

test("letterhead settings are clamped and layers decide whether the built-in header prints", () => {
  const withHeader = normalizeOfferLetterTemplate({ headerImageUrl: "s3://bucket/org/header.png", marginTopMm: 999, fontSizePt: 2, footerPages: "LAST", headerPages: "nonsense" });
  assert.equal(withHeader.standardHeader, false);
  assert.equal(withHeader.marginTopMm, 120);
  assert.equal(withHeader.fontSizePt, 9);
  assert.equal(withHeader.footerPages, "LAST");
  assert.equal(withHeader.headerPages, "ALL");
  assert.equal(normalizeOfferLetterTemplate({ headerImageUrl: "javascript:alert(1)" }).headerImageUrl, "");
  assert.equal(normalizeOfferLetterTemplate({ headerImageUrl: "s3://b/h.png", standardHeader: true }).standardHeader, true);
});

test("a company with only the old single template gets one entry; defaults and limits hold", () => {
  const legacy = normalizeOfferCollection({ OFFER_LETTER_TEMPLATE: { title: "OLD TITLE" } });
  assert.equal(legacy.items.length, 1);
  assert.equal(legacy.items[0].template.title, "OLD TITLE");
  assert.equal(legacy.defaultId, legacy.items[0].id);

  const many = normalizeOfferCollection({ OFFER_LETTER_TEMPLATES: { defaultId: "missing", items: Array.from({ length: 15 }, (_, i) => ({ id: `T${i}`, name: `Template ${i}`, template: {} })) } });
  assert.equal(many.items.length, 10);
  assert.equal(many.defaultId, "T0");
  const bad = normalizeOfferCollection({ OFFER_LETTER_TEMPLATES: { items: [{ id: "bad id!", name: "x" }, { id: "ok_1", name: "Fine" }, { id: "ok_1", name: "Duplicate" }] } });
  assert.deepEqual(bad.items.map((item) => item.id), ["ok_1"]);
});

test("private image references are presented as authenticated routes and shared files are tracked", () => {
  const collection = normalizeOfferCollection({ OFFER_LETTER_TEMPLATES: { items: [
    { id: "A", name: "A", template: { headerImageUrl: "s3://private-bucket/org/branding/h.png" } },
    { id: "B", name: "B", template: { headerImageUrl: "s3://private-bucket/org/branding/h.png", letterheadPdf: { provider: "s3", key: "org/onboarding/lh.pdf" } } },
  ] } });
  const presented = presentOfferLetterTemplate(collection.items[0].template, "A");
  assert.match(presented.headerImageUrl, /^\/api\/organization\/offer-letter-templates\/A\/assets\/header\/file\?v=[a-z0-9]+$/);
  assert.equal(JSON.stringify(presented).includes("private-bucket"), false);
  const refs = referencedAssets(collection);
  assert.equal(refs.has("s3://private-bucket/org/branding/h.png"), true);
  assert.equal(refs.has("s3:org/onboarding/lh.pdf"), true);
});

test("the standard letter renders one page and the custom letter flows across pages", async () => {
  const standard = await generateOfferLetterPdf({ offer: offer(normalizeOfferLetterTemplate({})), companyName: "Acme" });
  assert.equal(standard.subarray(0, 5).toString(), "%PDF-");
  assert.equal((await PDFDocument.load(standard)).getPageCount(), 1);

  const paragraph = "The company will have sole ownership rights to all intellectual property created during your association with us. ".repeat(6);
  const custom = normalizeOfferLetterTemplate({
    layout: "CUSTOM",
    showDate: true,
    standardHeader: false,
    acceptanceEnabled: true,
    blocks: [
      { id: "g", type: "paragraph", text: "Dear {{candidateName}}, your salary is Rs {{annualCtcNumber}}. {{notAThing}}" },
      { id: "pb", type: "pagebreak" },
      { id: "h", type: "heading", text: "ANNEXURE" },
      ...Array.from({ length: 8 }, (_, i) => ({ id: `p${i}`, type: "paragraph", text: paragraph })),
      { id: "b1", type: "bullet", text: "First point" },
      { id: "b2", type: "bullet", text: "Second point" },
    ],
  });
  const pdf = await generateOfferLetterPdf({ offer: offer(custom), companyName: "Acme" });
  const pages = (await PDFDocument.load(pdf)).getPageCount();
  assert.equal(pages >= 3, true, `expected several pages, got ${pages}`);
});

test("an offer whose stored images are gone still renders instead of failing", async () => {
  const template = normalizeOfferLetterTemplate({ headerImageUrl: "https://example.invalid/missing-header.png", backgroundImageUrl: "https://example.invalid/missing-bg.png", letterheadPdf: { provider: "cloudinary", key: "x", url: "https://example.invalid/missing.pdf", fileName: "a.pdf" } });
  const pdf = await generateOfferLetterPdf({ offer: offer(template), companyName: "Acme" });
  assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
});

test("an offer uses the template HR picked, then the one it was approved with, then the company default", () => {
  const { resolveOfferTemplate } = require("../src/utils/offerLetterTemplate");
  const organization = { hrAccess: { OFFER_LETTER_TEMPLATES: { defaultId: "MAIN", items: [
    { id: "MAIN", name: "Main", template: { title: "MAIN TITLE" } },
    { id: "INTERN", name: "Intern", template: { title: "INTERN TITLE" } },
  ] } } };
  assert.equal(resolveOfferTemplate(organization).template.title, "MAIN TITLE");
  assert.equal(resolveOfferTemplate(organization, "INTERN").id, "INTERN");
  assert.equal(resolveOfferTemplate(organization, undefined, "INTERN").template.title, "INTERN TITLE");
  // The pick wins over the id stored on the offer; an unknown or deleted id falls back safely.
  assert.equal(resolveOfferTemplate(organization, "MAIN", "INTERN").id, "MAIN");
  assert.equal(resolveOfferTemplate(organization, "DELETED").id, "MAIN");
  assert.equal(resolveOfferTemplate({}).id, "default");
  assert.equal(resolveOfferTemplate(null).template.layout, "STANDARD");
});
