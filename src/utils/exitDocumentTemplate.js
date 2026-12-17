const DEFAULT_EXIT_DOCUMENT_TEMPLATES = {
  branding: {
    primaryColor: "#4f46e5",
    backgroundColor: "#ffffff",
    footer: "This is a digitally generated document. Please retain a copy for your records.",
    signatoryName: "",
    signatureImageUrl: "",
    stampImageUrl: "",
    backgroundImageUrl: "",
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

const safeImageRef = (value) => {
  const result = String(value ?? "").trim();
  return /^(?:s3:\/\/[^\s<>"']+|https:\/\/[^\s<>"']+|\/api\/organization\/exit-document-assets\/(?:signature|stamp|background)-file)$/i.test(result)
    ? result.slice(0, 1000)
    : "";
};

const normalizeExitDocumentTemplates = (value = {}) => {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const result = { branding: { ...DEFAULT_EXIT_DOCUMENT_TEMPLATES.branding } };
  result.branding.primaryColor = /^#[0-9a-f]{6}$/i.test(String(source.branding?.primaryColor || "")) ? source.branding.primaryColor : result.branding.primaryColor;
  result.branding.backgroundColor = /^#[0-9a-f]{6}$/i.test(String(source.branding?.backgroundColor || "")) ? source.branding.backgroundColor : result.branding.backgroundColor;
  result.branding.footer = text(source.branding?.footer, result.branding.footer, 500);
  result.branding.signatoryName = text(source.branding?.signatoryName, "", 120);
  result.branding.signatureImageUrl = safeImageRef(source.branding?.signatureImageUrl);
  result.branding.stampImageUrl = safeImageRef(source.branding?.stampImageUrl);
  result.branding.backgroundImageUrl = safeImageRef(source.branding?.backgroundImageUrl);
  for (const key of ["FF_STATEMENT", "CLEARANCE_CERTIFICATE", "RELIEVING_LETTER", "EXPERIENCE_LETTER"]) {
    result[key] = {};
    for (const [field, fallback] of Object.entries(DEFAULT_EXIT_DOCUMENT_TEMPLATES[key])) {
      const value = source[key]?.[field];
      const contentField = field.includes("paragraph") || field === "introduction" || field === "closing" || field === "body";
      result[key][field] = contentField && typeof value === "string" && !value.trim()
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
      subtitle: text(item.subtitle, "Official employee separation document", 240),
      body: text(item.body, "This document confirms the employee's separation from {{companyName}}.", 6000),
      signatoryTitle: text(item.signatoryTitle, "Authorized Signatory", 180),
    });
    return items;
  }, []);
  return result;
};

const presentExitDocumentTemplates = (value) => {
  const templates = normalizeExitDocumentTemplates(value);
  for (const field of ["signatureImageUrl", "stampImageUrl", "backgroundImageUrl"]) {
    if (templates.branding[field].startsWith("s3://")) {
      const kind = field === "signatureImageUrl" ? "signature" : field === "stampImageUrl" ? "stamp" : "background";
      templates.branding[field] = `/api/organization/exit-document-assets/${kind}-file`;
    }
  }
  return templates;
};

module.exports = { DEFAULT_EXIT_DOCUMENT_TEMPLATES, normalizeExitDocumentTemplates, presentExitDocumentTemplates };
