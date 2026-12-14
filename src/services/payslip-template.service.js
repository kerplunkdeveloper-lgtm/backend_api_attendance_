const prisma = require("../config/database");
const { getDownloadUrl } = require("../config/s3");

const resolveStoredAssetUrl = async (value, organizationId) => {
  const match = String(value || "").match(/^s3:\/\/[^/]+\/(.+)$/);
  return match ? getDownloadUrl(match[1], 300, organizationId) : value;
};

const DEFAULT_PRESETS = [
  {
    key: "MODERN_CORPORATE",
    name: "Corporate Slate",
    badge: "Most Popular",
    description: "Executive dual-column corporate format with crisp borders, statutory summary, and formal sign-off.",
    primaryColor: "#4f46e5",
    accentColor: "#0f172a",
    fontFamily: "Inter",
    headerLayout: "SPLIT",
    showBankDetails: true,
    showPanUan: true,
    showLeaveBalances: true,
    showAttendanceSummary: true,
    showOvertimeDetails: true,
    showNetSalaryInWords: true,
    showBarcodeOrQr: true,
    declarationText: "This is a computer-generated payslip and does not require a physical seal or signature.",
  },
  {
    key: "MINIMALIST",
    name: "Modern Minimalist",
    badge: "Clean & Modern",
    description: "Borderless tables, subtle background tints, prominent brand typography, and streamlined metrics.",
    primaryColor: "#0284c7",
    accentColor: "#334155",
    fontFamily: "Outfit",
    headerLayout: "CENTERED",
    showBankDetails: true,
    showPanUan: false,
    showLeaveBalances: true,
    showAttendanceSummary: true,
    showOvertimeDetails: true,
    showNetSalaryInWords: true,
    showBarcodeOrQr: false,
    declarationText: "Confidential document issued by authorized Human Resources & Payroll office.",
  },
  {
    key: "EXECUTIVE",
    name: "Executive Navy",
    badge: "Enterprise Standard",
    description: "Header band with deep midnight navy tone, statutory identification banner, and badge pill tags.",
    primaryColor: "#0f172a",
    accentColor: "#d97706",
    fontFamily: "Roboto",
    headerLayout: "BANNER",
    showBankDetails: true,
    showPanUan: true,
    showLeaveBalances: true,
    showAttendanceSummary: true,
    showOvertimeDetails: true,
    showNetSalaryInWords: true,
    showBarcodeOrQr: true,
    declarationText: "Official statement of earnings and statutory withholdings under corporate compliance.",
  },
  {
    key: "STATEMENT_CLASSIC",
    name: "Statement Classic",
    badge: "New",
    description: "Clean single-page statement: employee summary, highlighted net-pay card, side-by-side earnings and deductions, amount in words.",
    primaryColor: "#059669",
    accentColor: "#0f172a",
    fontFamily: "Inter",
    headerLayout: "SPLIT",
    showBankDetails: false,
    showPanUan: true,
    showLeaveBalances: false,
    showAttendanceSummary: true,
    showOvertimeDetails: true,
    showNetSalaryInWords: true,
    showBarcodeOrQr: false,
    declarationText: "This document has been automatically generated; therefore, a signature is not required.",
  },
  {
    key: "STATEMENT_YTD",
    name: "Statement with YTD",
    badge: "New",
    description: "Statement layout with a year-to-date column beside every earning and deduction: employee summary, net-pay card with paid and LOP days, PAN, UAN and ESI numbers, amount in words.",
    primaryColor: "#059669",
    accentColor: "#0f172a",
    fontFamily: "Inter",
    headerLayout: "SPLIT",
    showBankDetails: false,
    showPanUan: true,
    showLeaveBalances: false,
    showAttendanceSummary: true,
    showOvertimeDetails: true,
    showNetSalaryInWords: true,
    showBarcodeOrQr: false,
    declarationText: "This document has been automatically generated; therefore, a signature is not required.",
  },
  {
    key: "CLASSIC_COMPACT",
    name: "Classic Compact",
    badge: "Print Optimized",
    description: "High-density single-sheet format designed for low-ink business printers and statutory records.",
    primaryColor: "#16a34a",
    accentColor: "#1e293b",
    fontFamily: "Arial",
    headerLayout: "SPLIT",
    showBankDetails: true,
    showPanUan: true,
    showLeaveBalances: false,
    showAttendanceSummary: true,
    showOvertimeDetails: false,
    showNetSalaryInWords: true,
    showBarcodeOrQr: false,
    declarationText: "System generated salary advice statement.",
  },
];

class PayslipTemplateService {
  /**
   * List system preset definitions
   */
  getPresets() {
    return DEFAULT_PRESETS;
  }

  /**
   * Get active template for organization (or fallback to organization default)
   */
  async getOrganizationTemplate(organizationId) {
    let template = await prisma.payslipTemplate.findUnique({
      where: { organizationId },
    });

    if (!template) {
      // Find organization name & address to auto-populate default template
      const org = await prisma.organization.findUnique({
        where: { id: organizationId },
        select: { name: true, email: true, phone: true },
      });

      const defaultPreset = DEFAULT_PRESETS[0];

      template = await prisma.payslipTemplate.create({
        data: {
          organizationId,
          name: defaultPreset.name,
          templateKey: defaultPreset.key,
          companyName: org?.name || "",
          contactEmail: org?.email || "",
          contactPhone: org?.phone || "",
          addressLine1: "",
          addressLine2: "",
          taxIdentifierLabel: "CIN / GSTIN",
          taxIdentifierValue: "",
          primaryColor: defaultPreset.primaryColor,
          accentColor: defaultPreset.accentColor,
          fontFamily: defaultPreset.fontFamily,
          headerLayout: defaultPreset.headerLayout,
          showBankDetails: defaultPreset.showBankDetails,
          showPanUan: defaultPreset.showPanUan,
          showLeaveBalances: defaultPreset.showLeaveBalances,
          showAttendanceSummary: defaultPreset.showAttendanceSummary,
          showOvertimeDetails: defaultPreset.showOvertimeDetails,
          showNetSalaryInWords: defaultPreset.showNetSalaryInWords,
          showBarcodeOrQr: defaultPreset.showBarcodeOrQr,
          declarationText: defaultPreset.declarationText,
        },
      });
    }

    if (template && (template.logoUrl || template.signatureImageUrl)) {
      return {
        ...template,
        logoUrl: await resolveStoredAssetUrl(template.logoUrl, organizationId),
        signatureImageUrl: await resolveStoredAssetUrl(template.signatureImageUrl, organizationId),
      };
    }
    return template;
  }

  /**
   * Upsert custom template settings for organization
   */
  async upsertOrganizationTemplate(organizationId, data) {
    const existing = await prisma.payslipTemplate.findUnique({ where: { organizationId } });
    const submittedLogo = data.logoUrl;
    const submittedSignature = data.signatureImageUrl;
    const logoUrl = existing?.logoUrl?.startsWith("s3://") && /^https?:\/\//i.test(String(submittedLogo || ""))
      ? existing.logoUrl
      : submittedLogo !== undefined
        ? submittedLogo
        : existing?.logoUrl || null;
    // The UI receives a short-lived S3 preview URL. Never replace the durable
    // s3:// reference with that temporary URL when the template is saved.
    const signatureImageUrl = existing?.signatureImageUrl?.startsWith("s3://") && /^https?:\/\//i.test(String(submittedSignature || ""))
      ? existing.signatureImageUrl
      : submittedSignature !== undefined
        ? submittedSignature
        : existing?.signatureImageUrl || null;
    const payload = {
      name: data.name !== undefined ? data.name : (existing?.name || "Custom Payslip Template"),
      templateKey: data.templateKey !== undefined ? data.templateKey : (existing?.templateKey || "MODERN_CORPORATE"),
      logoUrl,
      companyName: data.companyName !== undefined ? data.companyName : existing?.companyName,
      addressLine1: data.addressLine1 !== undefined ? data.addressLine1 : existing?.addressLine1,
      addressLine2: data.addressLine2 !== undefined ? data.addressLine2 : existing?.addressLine2,
      taxIdentifierLabel: data.taxIdentifierLabel !== undefined ? data.taxIdentifierLabel : (existing?.taxIdentifierLabel || "CIN / GSTIN"),
      taxIdentifierValue: data.taxIdentifierValue !== undefined ? data.taxIdentifierValue : existing?.taxIdentifierValue,
      contactEmail: data.contactEmail !== undefined ? data.contactEmail : existing?.contactEmail,
      contactPhone: data.contactPhone !== undefined ? data.contactPhone : existing?.contactPhone,
      primaryColor: data.primaryColor !== undefined ? data.primaryColor : (existing?.primaryColor || "#4f46e5"),
      accentColor: data.accentColor !== undefined ? data.accentColor : (existing?.accentColor || "#0f172a"),
      fontFamily: data.fontFamily !== undefined ? data.fontFamily : (existing?.fontFamily || "Inter"),
      headerLayout: data.headerLayout !== undefined ? data.headerLayout : (existing?.headerLayout || "SPLIT"),
      showBankDetails: data.showBankDetails !== undefined ? Boolean(data.showBankDetails) : Boolean(existing?.showBankDetails),
      showPanUan: data.showPanUan !== undefined ? Boolean(data.showPanUan) : Boolean(existing?.showPanUan),
      showLeaveBalances: data.showLeaveBalances !== undefined ? Boolean(data.showLeaveBalances) : Boolean(existing?.showLeaveBalances),
      showAttendanceSummary: data.showAttendanceSummary !== undefined ? Boolean(data.showAttendanceSummary) : Boolean(existing?.showAttendanceSummary),
      showOvertimeDetails: data.showOvertimeDetails !== undefined ? Boolean(data.showOvertimeDetails) : Boolean(existing?.showOvertimeDetails),
      showNetSalaryInWords: data.showNetSalaryInWords !== undefined ? Boolean(data.showNetSalaryInWords) : Boolean(existing?.showNetSalaryInWords),
      showBarcodeOrQr: data.showBarcodeOrQr !== undefined ? Boolean(data.showBarcodeOrQr) : Boolean(existing?.showBarcodeOrQr),
      signatoryName: data.signatoryName !== undefined ? data.signatoryName : existing?.signatoryName,
      signatoryTitle: data.signatoryTitle !== undefined ? data.signatoryTitle : existing?.signatoryTitle,
      signatureImageUrl,
      declarationText: data.declarationText !== undefined ? data.declarationText : (existing?.declarationText || "This is a computer-generated payslip and does not require a physical seal or signature."),
      footerNotes: data.footerNotes !== undefined ? data.footerNotes : existing?.footerNotes,
      customHtml: data.customHtml !== undefined ? data.customHtml : existing?.customHtml,
      customCss: data.customCss !== undefined ? data.customCss : existing?.customCss,
    };

    // HTML with fixed sample text would give every employee the same name and salary.
    if (data.customHtml !== undefined && payload.templateKey === "CUSTOM_HTML") {
      const missing = ["employeeName", "netSalary"].filter((field) => !new RegExp(`\\{\\{\\s*${field}\\s*\\}\\}`).test(String(data.customHtml || "")));
      if (missing.length) {
        throw Object.assign(new Error(`The HTML needs ${missing.map((field) => `{{${field}}}`).join(" and ")} so each employee sees their own payslip.`), { statusCode: 400 });
      }
    }

    return await prisma.payslipTemplate.upsert({
      where: { organizationId },
      update: payload,
      create: {
        organizationId,
        ...payload,
      },
    });
  }

  /**
   * Reset template to a specific system preset
   */
  async resetToPreset(organizationId, presetKey) {
    const preset = DEFAULT_PRESETS.find((p) => p.key === presetKey) || DEFAULT_PRESETS[0];
    const org = await prisma.organization.findUnique({
      where: { id: organizationId },
      select: { name: true, email: true, phone: true },
    });

    return await prisma.payslipTemplate.upsert({
      where: { organizationId },
      update: {
        name: preset.name,
        templateKey: preset.key,
        primaryColor: preset.primaryColor,
        accentColor: preset.accentColor,
        fontFamily: preset.fontFamily,
        headerLayout: preset.headerLayout,
        showBankDetails: preset.showBankDetails,
        showPanUan: preset.showPanUan,
        showLeaveBalances: preset.showLeaveBalances,
        showAttendanceSummary: preset.showAttendanceSummary,
        showOvertimeDetails: preset.showOvertimeDetails,
        showNetSalaryInWords: preset.showNetSalaryInWords,
        showBarcodeOrQr: preset.showBarcodeOrQr,
        declarationText: preset.declarationText,
        customHtml: null,
        customCss: null,
      },
      create: {
        organizationId,
        name: preset.name,
        templateKey: preset.key,
        companyName: org?.name || "",
        contactEmail: org?.email || "",
        contactPhone: org?.phone || "",
        addressLine1: "",
        taxIdentifierLabel: "CIN / GSTIN",
        taxIdentifierValue: "",
        primaryColor: preset.primaryColor,
        accentColor: preset.accentColor,
        fontFamily: preset.fontFamily,
        headerLayout: preset.headerLayout,
        showBankDetails: preset.showBankDetails,
        showPanUan: preset.showPanUan,
        showLeaveBalances: preset.showLeaveBalances,
        showAttendanceSummary: preset.showAttendanceSummary,
        showOvertimeDetails: preset.showOvertimeDetails,
        showNetSalaryInWords: preset.showNetSalaryInWords,
        showBarcodeOrQr: preset.showBarcodeOrQr,
        declarationText: preset.declarationText,
      },
    });
  }
}

module.exports = new PayslipTemplateService();
module.exports.resolveStoredAssetUrl = resolveStoredAssetUrl;
