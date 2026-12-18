/**
 * Offer letter templates.
 *
 * A template is either the STANDARD layout (greeting, introduction, details table, terms) or a
 * CUSTOM layout made of content blocks (headings, paragraphs, bullets, page breaks). Both can sit on a
 * letterhead built from independent layers: header image, footer image, full-page background and a PDF.
 * Templates saved before these fields existed keep working: missing fields fall back to defaults that
 * reproduce the old letter.
 */

const DEFAULT_OFFER_LETTER_TEMPLATE = {
  title: "EMPLOYMENT OFFER LETTER",
  greeting: "Dear {{candidateName}},",
  introduction: "We are pleased to offer you employment with {{companyName}}. We believe your skills and experience will be a valuable addition to our team.",
  terms: [
    "Probation period: 3 months.",
    "Notice period: 30 days after confirmation.",
    "Working hours: As per company policy.",
    "This offer is subject to verification of the information and documents provided during onboarding.",
    "Compensation, benefits and leave are governed by the company's current policies and applicable law.",
    "You must protect confidential company, customer and employee information and use personal data only for authorized business purposes.",
    "All work product and intellectual property created during employment for company business belongs to the company, subject to applicable law.",
    "This offer may be withdrawn or employment may be terminated in accordance with company policy, the employment agreement and applicable law.",
  ],
  signatoryName: "",
  signatoryTitle: "Authorized signatory",
  primaryColor: "#163b8f",
  footer: "This is a digitally generated offer letter. Please retain a copy for your records.",
};

const MAX_TEMPLATES = 10;
const MAX_BLOCKS = 80;
const BLOCK_TYPES = new Set(["heading", "paragraph", "bullet", "pagebreak", "spacer"]);

// Image fields that only the upload and remove endpoints may change.
const OFFER_ASSET_FIELDS = {
  signature: "signatureImageUrl",
  stamp: "stampImageUrl",
  background: "backgroundImageUrl",
  header: "headerImageUrl",
  footer: "footerImageUrl",
};

const clean = (value, fallback, max = 1000) => {
  const text = String(value ?? "").trim();
  return text ? text.slice(0, max) : fallback;
};
// Text a user may clear on purpose: an empty string is kept, only a missing value uses the fallback.
const optional = (value, fallback, max = 1000) => (typeof value === "string" ? value.trim().slice(0, max) : fallback);
const bool = (value, fallback) => (typeof value === "boolean" ? value : fallback);
const clamp = (value, fallback, min, max) => {
  const number = Number(value);
  if (value === null || value === undefined || value === "" || !Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
};
const imageRef = (value) => {
  const result = String(value ?? "").trim();
  return /^(?:s3:\/\/[^\s<>"']+|https:\/\/[^\s<>"']+)$/i.test(result) ? result.slice(0, 1000) : "";
};
const storedFile = (value) => (value && typeof value === "object" ? {
  provider: ["s3", "cloudinary"].includes(String(value.provider || "").toLowerCase()) ? String(value.provider).toLowerCase() : null,
  key: String(value.key || "").trim().slice(0, 500) || null,
  url: /^https:\/\/[^\s"'<>]+$/i.test(String(value.url || "")) ? String(value.url) : null,
  fileName: clean(value.fileName, "document.pdf", 180),
  bytes: Math.max(0, Number(value.bytes) || 0),
} : null);

const normalizeBlocks = (value) => {
  const list = Array.isArray(value) ? value.slice(0, MAX_BLOCKS) : [];
  const seen = new Set();
  return list.reduce((blocks, block, index) => {
    if (!block || typeof block !== "object") return blocks;
    const type = BLOCK_TYPES.has(block.type) ? block.type : "paragraph";
    let id = /^[A-Za-z0-9_-]{1,40}$/.test(String(block.id || "")) ? String(block.id) : `b${index}_${Math.random().toString(36).slice(2, 7)}`;
    if (seen.has(id)) id = `${id}_${index}`;
    seen.add(id);
    const text = type === "pagebreak" || type === "spacer" ? "" : String(block.text ?? "").slice(0, 3000);
    // A page break or space needs no text; empty text blocks are dropped.
    if (type !== "pagebreak" && type !== "spacer" && !text.trim()) return blocks;
    blocks.push({ id, type, text });
    return blocks;
  }, []);
};

const normalizeOfferLetterTemplate = (value = {}) => {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const blocks = normalizeBlocks(source.blocks);
  const images = Object.fromEntries(Object.values(OFFER_ASSET_FIELDS).map((field) => [field, imageRef(source[field])]));
  const letterheadPdf = storedFile(source.letterheadPdf);
  const hasLayer = Boolean(images.headerImageUrl || images.backgroundImageUrl || letterheadPdf);
  const requestedLayout = String(source.layout || "").toUpperCase();
  return {
    layout: requestedLayout === "CUSTOM" ? "CUSTOM" : "STANDARD",
    title: clean(source.title, DEFAULT_OFFER_LETTER_TEMPLATE.title, 120),
    showTitle: bool(source.showTitle, true),
    greeting: clean(source.greeting, DEFAULT_OFFER_LETTER_TEMPLATE.greeting, 300),
    introduction: clean(source.introduction, DEFAULT_OFFER_LETTER_TEMPLATE.introduction, 1200),
    terms: (() => {
      const terms = Array.isArray(source.terms) ? source.terms.map((term) => String(term || "").trim()).filter(Boolean).slice(0, 8).map((term) => term.slice(0, 400)) : [];
      const originalDefault = DEFAULT_OFFER_LETTER_TEMPLATE.terms.slice(0, 4);
      return terms.length === originalDefault.length && terms.every((term, index) => term === originalDefault[index]) ? DEFAULT_OFFER_LETTER_TEMPLATE.terms : (terms.length ? terms : DEFAULT_OFFER_LETTER_TEMPLATE.terms);
    })(),
    // Custom content
    blocks,
    showDate: bool(source.showDate, false),
    dateLine: optional(source.dateLine, "Date : {{offerDate}}", 120),
    includeDetailsTable: bool(source.includeDetailsTable, requestedLayout !== "CUSTOM"),
    // Acceptance block for the candidate to sign
    acceptanceEnabled: bool(source.acceptanceEnabled, false),
    acceptanceText: optional(source.acceptanceText, "I, {{candidateName}}, confirm that I have read the terms of employment set out in this letter, that I fully understand them and their implications, and that I now accept the offer of employment.", 1200),
    // Signature
    closingText: optional(source.closingText, "Sincerely,", 300),
    signatoryName: clean(source.signatoryName, "", 120),
    signatoryTitle: clean(source.signatoryTitle, DEFAULT_OFFER_LETTER_TEMPLATE.signatoryTitle, 120),
    showCompanyUnderSignature: bool(source.showCompanyUnderSignature, false),
    // Look
    primaryColor: /^#[0-9a-f]{6}$/i.test(String(source.primaryColor || "")) ? source.primaryColor : DEFAULT_OFFER_LETTER_TEMPLATE.primaryColor,
    fontFamily: source.fontFamily === "SERIF" ? "SERIF" : "SANS",
    fontSizePt: clamp(source.fontSizePt, 10.5, 9, 13),
    showPageNumbers: bool(source.showPageNumbers, false),
    footer: optional(source.footer, DEFAULT_OFFER_LETTER_TEMPLATE.footer, 400),
    // Letterhead layers
    ...images,
    letterheadPdf,
    standardHeader: bool(source.standardHeader, !hasLayer),
    headerPages: source.headerPages === "FIRST" ? "FIRST" : "ALL",
    footerPages: source.footerPages === "LAST" ? "LAST" : "ALL",
    marginTopMm: clamp(source.marginTopMm, 18, 6, 120),
    marginBottomMm: clamp(source.marginBottomMm, 18, 6, 100),
    marginSideMm: clamp(source.marginSideMm, 19, 8, 45),
    // Bookkeeping
    sourceType: ["EDITOR", "JSON", "CSV", "TXT", "MD", "HTML", "DOCX"].includes(String(source.sourceType || "").toUpperCase()) ? String(source.sourceType).toUpperCase() : "EDITOR",
    sourceFileName: clean(source.sourceFileName, "", 180),
    version: Number.isInteger(Number(source.version)) && Number(source.version) > 0 ? Number(source.version) : 1,
    status: ["DRAFT", "ACTIVE", "ARCHIVED"].includes(String(source.status || "").toUpperCase()) ? String(source.status).toUpperCase() : "ACTIVE",
    // A PDF form to fill in (advanced). Replaces the built-in letter when present.
    pdf: storedFile(source.pdf) ? { ...storedFile(source.pdf), fileName: clean(source.pdf?.fileName, "offer-letter-template.pdf", 180) } : null,
    pdfFields: source.pdfFields && typeof source.pdfFields === "object" && !Array.isArray(source.pdfFields)
      ? Object.fromEntries(Object.entries(source.pdfFields).slice(0, 30).map(([key, field]) => [String(key).slice(0, 80), {
        page: Math.max(1, Math.round(Number(field?.page) || 1)),
        x: Math.max(0, Number(field?.x) || 0),
        y: Math.max(0, Number(field?.y) || 0),
        fontSize: Math.min(48, Math.max(6, Number(field?.fontSize) || 10)),
        color: /^#[0-9a-f]{6}$/i.test(String(field?.color || "")) ? String(field.color) : "#111827",
        maxWidth: Math.max(0, Number(field?.maxWidth) || 0),
      }])) : {},
  };
};

// ── Collection of templates ────────────────────────────────────────────────

const templateId = (value) => (/^[A-Za-z0-9_-]{1,40}$/.test(String(value || "")) ? String(value) : null);
const newTemplateId = () => `T${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();

/** Reads the organization's templates. A company that only has the single legacy template gets one entry. */
const normalizeOfferCollection = (hrAccess) => {
  const raw = hrAccess && typeof hrAccess === "object" ? hrAccess.OFFER_LETTER_TEMPLATES : null;
  const seen = new Set();
  const items = (Array.isArray(raw?.items) ? raw.items : []).slice(0, MAX_TEMPLATES).reduce((list, item) => {
    const id = templateId(item?.id);
    if (!id || seen.has(id)) return list;
    seen.add(id);
    list.push({ id, name: clean(item.name, "Offer letter", 80), template: normalizeOfferLetterTemplate(item.template) });
    return list;
  }, []);
  if (!items.length) items.push({ id: "default", name: "Standard offer letter", template: normalizeOfferLetterTemplate(hrAccess?.OFFER_LETTER_TEMPLATE || DEFAULT_OFFER_LETTER_TEMPLATE) });
  const defaultId = items.some((item) => item.id === raw?.defaultId) ? raw.defaultId : items[0].id;
  return { defaultId, items };
};

/** Image references the stored template holds, for deciding when a storage object can be deleted. */
const referencedAssets = (collection) => {
  const refs = new Set();
  for (const item of collection.items) {
    for (const field of Object.values(OFFER_ASSET_FIELDS)) if (item.template[field]) refs.add(item.template[field]);
    for (const file of [item.template.pdf, item.template.letterheadPdf]) if (file?.key) refs.add(`${file.provider}:${file.key}`);
  }
  return refs;
};

const fingerprint = (value) => {
  let hash = 0;
  for (const char of String(value)) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return hash.toString(36);
};

/** What the browser receives: private S3 references become authenticated file routes. */
const presentOfferLetterTemplate = (template, id) => {
  const presented = { ...normalizeOfferLetterTemplate(template) };
  for (const [kind, field] of Object.entries(OFFER_ASSET_FIELDS)) {
    if (presented[field].startsWith("s3://")) presented[field] = `/api/organization/offer-letter-templates/${id}/assets/${kind}/file?v=${fingerprint(presented[field])}`;
  }
  return presented;
};

/**
 * The offer letter template to use: the one HR picked for this offer, else the one already used for this
 * offer, else the company default. An unknown or deleted id falls back to the default instead of failing.
 */
const resolveOfferTemplate = (organization, ...candidateIds) => {
  const collection = normalizeOfferCollection(organization?.hrAccess);
  const wanted = candidateIds.find((id) => id && collection.items.some((item) => item.id === id));
  const item = collection.items.find((entry) => entry.id === (wanted || collection.defaultId)) || collection.items[0];
  return { id: item.id, name: item.name, template: item.template };
};

module.exports = {
  resolveOfferTemplate,
  DEFAULT_OFFER_LETTER_TEMPLATE,
  OFFER_ASSET_FIELDS,
  MAX_TEMPLATES,
  normalizeOfferLetterTemplate,
  normalizeOfferCollection,
  presentOfferLetterTemplate,
  referencedAssets,
  newTemplateId,
  templateId,
};
