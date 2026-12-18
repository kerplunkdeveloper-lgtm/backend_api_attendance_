const DEFAULT_EXIT_DOCUMENT_TEMPLATES = {
  branding: {
    primaryColor: "#4f46e5",
    backgroundColor: "#ffffff",
    footer: "This is a digitally generated document. Please retain a copy for your records.",
    signatoryName: "",
    signatureImageUrl: "",
    stampImageUrl: "",
    backgroundImageUrl: "",
    headerImageUrl: "",
    footerImageUrl: "",
    // STANDARD: built-in letterhead from the company profile.
    // HEADER_FOOTER: uploaded header and footer strips; the built-in letterhead is hidden.
    // FULL_PAGE: uploaded A4 letterhead behind the page; content stays inside the margins.
    letterheadMode: "STANDARD",
    headerHeightMm: 30,
    footerHeightMm: 18,
    marginTopMm: 16,
    marginBottomMm: 16,
    marginSideMm: 20,
    fontFamily: "SANS",
    showReference: true,
    showDate: true,
    showEmployeePhoto: false,
    // Extra letterhead content, printed with the built-in letterhead. Company name, address,
    // email and phone always come from the company profile.
    showLogo: true,
    tagline: "",
    website: "",
    registration: "",
  },
  FF_STATEMENT: {
    title: "Full & Final Settlement Statement",
    subtitle: "Formal Statement of Accounts & Separation Dues",
    paymentMode: "Bank NEFT / Direct Credit",
    signatoryTitle: "Authorized Signatory (HR / Finance)",
    acceptanceTitle: "Employee Acceptance Signature",
  },
  CLEARANCE_CERTIFICATE: {
    title: "No-Dues Clearance Certificate",
    subtitle: "Official Departmental Exit Sign-Off Form",
    introduction: "This is to certify that {{employeeName}} (Employee Code: {{employeeCode}}), working in the {{department}} department, has completed all necessary separation protocols and project handovers. The clearance status across all functional business units is recorded below:",
    closing: "Based on the verified endorsements above, the organization confirms that no assets or financial liabilities are outstanding.",
    leftSignatoryTitle: "Head of Human Resources",
    rightSignatoryTitle: "Corporate Finance Controller",
  },
  RELIEVING_LETTER: {
    title: "Relieving Order",
    subject: "Relieving Letter from Services of {{companyName}}",
    greeting: "Dear {{employeeName}},",
    paragraph1: "This has reference to your formal resignation letter dated {{resignationDate}}. We would like to confirm that your resignation has been accepted and you are hereby officially relieved from your duties and services at {{companyName}} with effect from the close of business hours on {{lastWorkingDay}}.",
    paragraph2: "We confirm that all company assets, credentials, and documentation under your stewardship have been satisfactorily returned and your Full & Final accounts have been settled in accordance with organizational policy.",
    paragraph3: "We take this opportunity to appreciate your contributions during your tenure with the organization and wish you every success in your future personal and professional endeavors.",
    signatoryTitle: "Authorized Signatory",
    signatorySubtitle: "People Operations & Human Resources",
  },
  EXPERIENCE_LETTER: {
    title: "Service & Experience Certificate",
    subtitle: "To Whomsoever It May Concern",
    body: "",
    paragraph1: "This is to certify that {{employeeName}} (Employee ID: {{employeeCode}}) was gainfully employed with {{companyName}} from {{joiningDate}} to {{lastWorkingDay}}.",
    paragraph2: "At the time of leaving the organization, {{employeeName}} was holding the position of {{designation}} in the {{department}} department, operating out of our {{branch}} office.",
    paragraph3: "During their tenure of employment with us, we observed them to be diligent, sincere, result-oriented, and professional in their conduct. Their character and commitment towards assigned responsibilities have been exemplary.",
    paragraph4: "We certify that they have performed their duties to our complete satisfaction and we wish them great success in all their future pursuits.",
    closingLabel: "For {{companyName}},",
    signatoryTitle: "Head of Human Resources",
    signatorySubtitle: "{{companyName}}",
  },
  customTemplates: [],
};

const text = (value, fallback, max) => {
  const result = String(value ?? "").trim();
  return (result || fallback).slice(0, max);
};

const ASSET_FIELDS = {
  signature: "signatureImageUrl",
  stamp: "stampImageUrl",
  background: "backgroundImageUrl",
  header: "headerImageUrl",
  footer: "footerImageUrl",
};

// Only references the server itself stored are kept. The presented /api/... route
// is never stored: updateExitDocumentTemplates keeps the current stored value instead.
const safeImageRef = (value) => {
  const result = String(value ?? "").trim();
  return /^(?:s3:\/\/[^\s<>"']+|https:\/\/[^\s<>"']+)$/i.test(result)
    ? result.slice(0, 1000)
    : "";
};

const clampNumber = (value, fallback, min, max) => {
  const number = Number(value);
  if (value === null || value === undefined || value === "" || !Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
};

const bool = (value, fallback) => (typeof value === "boolean" ? value : fallback);

const LETTERHEAD_MODES = new Set(["STANDARD", "HEADER_FOOTER", "FULL_PAGE"]);
const FONT_FAMILIES = new Set(["SANS", "SERIF"]);

// Short, stable fingerprint of a stored reference. A replaced image gets a new URL,
// so the browser does not keep showing the previous upload from its cache.
const fingerprint = (value) => {
  let hash = 0;
  for (const char of String(value)) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return hash.toString(36);
};

const normalizeExitDocumentTemplates = (value = {}) => {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const result = { branding: { ...DEFAULT_EXIT_DOCUMENT_TEMPLATES.branding } };
  result.branding.primaryColor = /^#[0-9a-f]{6}$/i.test(String(source.branding?.primaryColor || "")) ? source.branding.primaryColor : result.branding.primaryColor;
  result.branding.backgroundColor = /^#[0-9a-f]{6}$/i.test(String(source.branding?.backgroundColor || "")) ? source.branding.backgroundColor : result.branding.backgroundColor;
  result.branding.footer = text(source.branding?.footer, result.branding.footer, 500);
  result.branding.signatoryName = text(source.branding?.signatoryName, "", 120);
  for (const field of Object.values(ASSET_FIELDS)) result.branding[field] = safeImageRef(source.branding?.[field]);
  const requestedMode = String(source.branding?.letterheadMode || "");
  // Templates saved before letterhead modes existed used the background image as a full-page letterhead.
  result.branding.letterheadMode = LETTERHEAD_MODES.has(requestedMode)
    ? requestedMode
    : result.branding.backgroundImageUrl ? "FULL_PAGE" : "STANDARD";
  result.branding.headerHeightMm = clampNumber(source.branding?.headerHeightMm, 30, 10, 90);
  result.branding.footerHeightMm = clampNumber(source.branding?.footerHeightMm, 18, 6, 70);
  result.branding.marginTopMm = clampNumber(source.branding?.marginTopMm, 16, 6, 120);
  result.branding.marginBottomMm = clampNumber(source.branding?.marginBottomMm, 16, 6, 100);
  result.branding.marginSideMm = clampNumber(source.branding?.marginSideMm, 20, 8, 45);
  result.branding.fontFamily = FONT_FAMILIES.has(String(source.branding?.fontFamily)) ? source.branding.fontFamily : "SANS";
  result.branding.showReference = bool(source.branding?.showReference, true);
  result.branding.showDate = bool(source.branding?.showDate, true);
  result.branding.showEmployeePhoto = bool(source.branding?.showEmployeePhoto, false);
  result.branding.showLogo = bool(source.branding?.showLogo, true);
  result.branding.tagline = text(source.branding?.tagline, "", 120);
  result.branding.website = text(source.branding?.website, "", 120);
  result.branding.registration = text(source.branding?.registration, "", 200);
  for (const key of ["FF_STATEMENT", "CLEARANCE_CERTIFICATE", "RELIEVING_LETTER", "EXPERIENCE_LETTER"]) {
    result[key] = {};
    for (const [field, fallback] of Object.entries(DEFAULT_EXIT_DOCUMENT_TEMPLATES[key])) {
      const value = source[key]?.[field];
      const contentField = field.includes("paragraph") || field === "introduction" || field === "closing" || field === "body";
      // Every line except the title may be cleared on purpose, so a company can drop wording it does not use.
      // A missing field (older saved templates) still falls back to the standard wording.
      result[key][field] = field !== "title" && typeof value === "string" && !value.trim()
        ? ""
        : text(value, fallback, contentField ? 6000 : 300);
    }
  }
  const customTemplates = Array.isArray(source.customTemplates) ? source.customTemplates.slice(0, 20) : [];
  result.customTemplates = customTemplates.reduce((items, item) => {
    if (!item || typeof item !== "object" || !/^CUSTOM_[A-Z0-9_-]{1,60}$/.test(String(item.id || ""))) return items;
    items.push({
      id: String(item.id),
      name: text(item.name, "Custom exit document", 80),
      enabled: item.enabled !== false,
      title: text(item.title, "Custom Exit Document", 180),
      subtitle: typeof item.subtitle === "string" ? item.subtitle.trim().slice(0, 240) : "Official employee separation document",
      addressTo: item.addressTo === "EMPLOYEE" ? "EMPLOYEE" : "NONE",
      subject: typeof item.subject === "string" ? item.subject.trim().slice(0, 240) : "",
      body: text(item.body, "This document confirms the employee's separation from {{companyName}}.", 6000),
      closingLabel: text(item.closingLabel, "For {{companyName}}", 180),
      signatoryTitle: text(item.signatoryTitle, "Authorized Signatory", 180),
    });
    return items;
  }, []);
  return result;
};

const presentExitDocumentTemplates = (value) => {
  const templates = normalizeExitDocumentTemplates(value);
  for (const [kind, field] of Object.entries(ASSET_FIELDS)) {
    const reference = templates.branding[field];
    if (reference.startsWith("s3://")) {
      templates.branding[field] = `/api/organization/exit-document-assets/${kind}-file?v=${fingerprint(reference)}`;
    }
  }
  return templates;
};

module.exports = { ASSET_FIELDS, DEFAULT_EXIT_DOCUMENT_TEMPLATES, normalizeExitDocumentTemplates, presentExitDocumentTemplates };
