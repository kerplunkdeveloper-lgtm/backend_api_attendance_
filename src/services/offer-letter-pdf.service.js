const PDFDocument = require("pdfkit");
const { PDFDocument: EditablePdfDocument, rgb, StandardFonts } = require("pdf-lib");
const { DEFAULT_OFFER_LETTER_TEMPLATE, normalizeOfferLetterTemplate } = require("../utils/offerLetterTemplate");
const { getFileContent } = require("../config/s3");

const money = (value) => {
  const amount = Number(value || 0);
  return `INR ${amount.toLocaleString("en-IN")}`;
};

const dateText = (value) => {
  if (!value) return "To be confirmed";
  return new Date(value).toLocaleDateString("en-IN", {
    day: "2-digit",
    month: "long",
    year: "numeric",
  });
};

const fetchLogo = async (logoUrl) => {
  if (!/^https:\/\/[^\s"'<>]+$/i.test(String(logoUrl || ""))) return null;
  try {
    const response = await fetch(logoUrl);
    if (!response.ok) return null;
    const type = response.headers.get("content-type") || "";
    if (!type.startsWith("image/")) return null;
    return Buffer.from(await response.arrayBuffer());
  } catch {
    return null;
  }
};

const fieldValue = (key, offer, companyName) => {
  // PDF editors commonly produce field names such as candidate_name or
  // joining-date instead of the placeholder names used by the offer editor.
  // Resolve those names before interpolation so a custom PDF is not sent as
  // an otherwise empty background template.
  const normalized = String(key || "")
    .replace(/^\{\{|\}\}$/g, "")
    .replace(/[^a-z0-9]/gi, "")
    .toLowerCase();
  const aliases = {
    name: "candidateName",
    fullname: "candidateName",
    candidatename: "candidateName",
    employeename: "candidateName",
    employeecode: "employeeCode",
    jobtitle: "designation",
    position: "designation",
    role: "designation",
    designation: "designation",
    dept: "department",
    department: "department",
    joiningdate: "joiningDate",
    dateofjoining: "joiningDate",
    startdate: "joiningDate",
    annualctc: "annualCtc",
    annualsalary: "annualCtc",
    ctc: "annualCtc",
    monthlyctc: "monthlyCtc",
    monthlysalary: "monthlyCtc",
    salary: "monthlyCtc",
    company: "companyName",
    companyname: "companyName",
  };
  return interpolateTemplate(`{{${aliases[normalized] || key}}}`, offer, companyName);
};
const pdfColor = (value) => {
  const hex = String(value || "#111827").replace("#", "");
  return rgb(parseInt(hex.slice(0, 2), 16) / 255, parseInt(hex.slice(2, 4), 16) / 255, parseInt(hex.slice(4, 6), 16) / 255);
};

const loadUploadedTemplate = async (pdf) => {
  if (!pdf) return null;
  if (pdf.provider === "s3" && pdf.key) return (await getFileContent(pdf.key, pdf.organizationId)).buffer;
  if (pdf.url) {
    const response = await fetch(pdf.url);
    if (!response.ok) throw new Error("Offer letter template could not be downloaded.");
    return Buffer.from(await response.arrayBuffer());
  }
  return null;
};

const generateFromUploadedTemplate = async ({ offer, companyName, template }) => {
  const pdf = await loadUploadedTemplate({ ...template.pdf, organizationId: offer.organizationId });
  if (!pdf) return null;
  const document = await EditablePdfDocument.load(pdf);
  const font = await document.embedFont(StandardFonts.Helvetica);
  const form = document.getForm();
  const fields = template.pdfFields || {};
  const configuredNames = Object.keys(fields);
  const formNames = configuredNames.length ? configuredNames : form.getFields().map((field) => field.getName());
  const filledCriticalFields = new Set();
  for (const name of formNames) {
    const field = fields[name] || { page: 1, x: 0, y: 0, fontSize: 10, color: "#111827" };
    const value = fieldValue(name, offer, companyName);
    if (value === `{{${name}}}`) continue;
    const normalizedName = String(name).replace(/[^a-z0-9]/gi, "").toLowerCase();
    let didFill = false;
    try {
      const formField = form.getTextField(name);
      formField.setText(value);
      didFill = true;
    } catch {
      if (!fields[name]) continue;
      const page = document.getPages()[Math.max(0, Number(field.page || 1) - 1)];
      if (!page) continue;
      const size = Number(field.fontSize || 10);
      page.drawText(value, { x: Number(field.x || 0), y: page.getHeight() - Number(field.y || 0) - size, size, font, color: pdfColor(field.color), maxWidth: Number(field.maxWidth || undefined) || undefined });
      didFill = true;
    }
    if (!didFill) continue;
    if (/^(candidate|employee)?name$/.test(normalizedName)) filledCriticalFields.add("candidateName");
    if (["designation", "jobtitle", "position", "role"].includes(normalizedName)) filledCriticalFields.add("designation");
    if (["joiningdate", "dateofjoining", "startdate"].includes(normalizedName)) filledCriticalFields.add("joiningDate");
    if (["annualctc", "annualsalary", "ctc"].includes(normalizedName)) filledCriticalFields.add("annualCtc");
    if (["monthlyctc", "monthlysalary", "salary"].includes(normalizedName)) filledCriticalFields.add("monthlyCtc");
  }
  const criticalFields = ["candidateName", "designation", "joiningDate", "annualCtc", "monthlyCtc"];
  if (criticalFields.some((key) => !filledCriticalFields.has(key))) appendOfferDetailsPage(document, offer, companyName);
  // pdf-lib does not reliably create visible appearances for newly assigned
  // form values until the appearances are regenerated explicitly.
  form.updateFieldAppearances(font);
  return Buffer.from(await document.save());
};

const appendOfferDetailsPage = (document, offer, companyName) => {
  const page = document.addPage([595.28, 841.89]);
  const regular = StandardFonts.Helvetica;
  const bold = StandardFonts.HelveticaBold;
  const color = (hex) => {
    const value = String(hex || "#163b8f").replace("#", "");
    return rgb(parseInt(value.slice(0, 2), 16) / 255, parseInt(value.slice(2, 4), 16) / 255, parseInt(value.slice(4, 6), 16) / 255);
  };
  const accent = color(offer.template?.primaryColor);
  page.drawText(companyName || offer.organizationName || "Company", { x: 52, y: 780, size: 12, font: bold, color: accent });
  page.drawText("OFFER DETAILS", { x: 52, y: 727, size: 21, font: bold, color: accent });
  page.drawText(`Reference: ${offer.referenceNo || "WP-OFFER"}`, { x: 52, y: 704, size: 10, font: regular, color: rgb(0.39, 0.45, 0.55) });
  page.drawLine({ start: { x: 52, y: 690 }, end: { x: 543, y: 690 }, thickness: 1, color: rgb(0.86, 0.89, 0.93) });
  const rows = [
    ["Candidate name", offer.candidateName || "Candidate"],
    ["Employee code", offer.employeeCode || "To be confirmed"],
    ["Designation", offer.designation || "To be confirmed"],
    ["Department", offer.department || "General"],
    ["Work location", offer.branch || "Corporate Headquarters"],
    ["Joining date", dateText(offer.expectedJoinDate)],
    ["Gross monthly salary", money(offer.compensation?.grossMonthly || offer.salary)],
    ["Annual CTC", money(offer.compensation?.ctcAnnual || Number(offer.salary || 0) * 12)],
  ];
  rows.forEach(([label, value], index) => {
    const y = 653 - index * 47;
    if (index % 2 === 0) page.drawRectangle({ x: 52, y: y - 12, width: 491, height: 38, color: rgb(0.96, 0.97, 0.99) });
    page.drawText(label, { x: 66, y, size: 10, font: bold, color: rgb(0.28, 0.34, 0.42) });
    page.drawText(String(value || "-"), { x: 250, y, size: 10, font: regular, color: rgb(0.07, 0.09, 0.13), maxWidth: 275 });
  });
  page.drawText("This page is included to ensure all offer terms remain visible when the uploaded template has unmapped fields.", { x: 52, y: 220, size: 8, font: regular, color: rgb(0.48, 0.53, 0.60), maxWidth: 490 });
};

const interpolateTemplate = (text, offer, companyName) => String(text || "")
  .replaceAll("{{candidateName}}", offer.candidateName || "Candidate")
  .replaceAll("{{employeeName}}", offer.candidateName || "Candidate")
  .replaceAll("{{employeeCode}}", offer.employeeCode || "To be confirmed")
  .replaceAll("{{email}}", offer.email || "To be confirmed")
  .replaceAll("{{phone}}", offer.phone || "To be confirmed")
  .replaceAll("{{currentAddress}}", offer.currentAddress || "Not specified")
  .replaceAll("{{companyName}}", companyName || "Clocked")
  .replaceAll("{{organizationName}}", offer.organizationName || companyName || "Clocked")
  .replaceAll("{{companyAddress}}", offer.companyAddress || "Company address not configured")
  .replaceAll("{{designation}}", offer.designation || "To be confirmed")
  .replaceAll("{{department}}", offer.department || "General")
  .replaceAll("{{workLocation}}", offer.branch || "Corporate Headquarters")
  .replaceAll("{{branch}}", offer.branch || "Corporate Headquarters")
  .replaceAll("{{joiningDate}}", dateText(offer.expectedJoinDate))
  .replaceAll("{{annualCtc}}", money(offer.compensation?.ctcAnnual || Number(offer.salary || 0) * 12))
  .replaceAll("{{monthlyCtc}}", money(offer.compensation?.grossMonthly || offer.salary))
  .replaceAll("{{salary}}", money(offer.compensation?.grossMonthly || offer.salary))
  .replaceAll("{{annualSalary}}", money(offer.compensation?.ctcAnnual || Number(offer.salary || 0) * 12))
  .replaceAll("{{employee_name}}", offer.candidateName || "Candidate")
  .replaceAll("{{joining_date}}", dateText(offer.expectedJoinDate))
  .replaceAll("{{basicMonthly}}", money(offer.compensation?.basicMonthly))
  .replaceAll("{{hraMonthly}}", money(offer.compensation?.hraMonthly))
  .replaceAll("{{specialAllowanceMonthly}}", money(offer.compensation?.specialAllowanceMonthly))
  .replaceAll("{{probationMonths}}", String(offer.terms?.probationMonths ?? 3))
  .replaceAll("{{noticePeriodDays}}", String(offer.terms?.noticePeriodDays || 30))
  .replaceAll("{{workingHours}}", offer.terms?.workingHours || "As per company policy")
  .replaceAll("{{issuedDate}}", dateText(offer.issuedDate))
  .replaceAll("{{referenceNo}}", offer.referenceNo || "WP-OFFER");

const generateOfferLetterPdf = async ({ offer, companyName, companyLogoUrl }) => {
  const template = normalizeOfferLetterTemplate(offer.template || DEFAULT_OFFER_LETTER_TEMPLATE);
  if (template.pdf) {
    const uploadedPdf = await generateFromUploadedTemplate({ offer, companyName, template });
    if (uploadedPdf) return uploadedPdf;
  }
  const interpolate = (text) => interpolateTemplate(text, offer, companyName);
  const document = new PDFDocument({ size: "A4", margin: 54, info: {
    Title: `Offer Letter - ${offer.candidateName}`,
    Author: companyName || "Clocked",
    Subject: "Employment Offer Letter",
  }});
  const chunks = [];
  document.on("data", (chunk) => chunks.push(chunk));

  const completed = new Promise((resolve, reject) => {
    document.on("end", () => resolve(Buffer.concat(chunks)));
    document.on("error", reject);
  });

  const logo = await fetchLogo(companyLogoUrl);
  if (logo) {
    try { document.image(logo, 54, 42, { fit: [150, 54], align: "left", valign: "center" }); } catch { /* text brand remains */ }
    try { document.save().opacity(0.035).image(logo, 205, 285, { fit: [180, 180], align: "center", valign: "center" }).restore(); } catch { /* watermark is optional */ }
  }

  document.font("Helvetica-Bold").fontSize(20).fillColor(template.primaryColor).text(companyName || "Clocked", 54, 108);
  document.font("Helvetica").fontSize(9).fillColor("#64748b").text(offer.companyAddress || "Company address not configured", 54, 132, { width: 487 });
  document.moveTo(54, 152).lineTo(541, 152).strokeColor("#dbe4f0").stroke();

  document.font("Helvetica-Bold").fontSize(18).fillColor(template.primaryColor).text(interpolate(template.title), 54, 184, { align: "center" });
  document.font("Helvetica").fontSize(9).fillColor("#64748b").text(`Reference: ${offer.referenceNo || "WP-OFFER"}  |  Issued: ${dateText(offer.issuedDate)}`, 54, 214, { align: "center" });

  document.font("Helvetica").fontSize(11).fillColor("#1f2937").text(interpolate(template.greeting), 54, 264);
  document.moveDown(1);
  document.text(interpolate(template.introduction));

  const rows = [
    ["Candidate", offer.candidateName],
    ["Designation", offer.designation || "To be confirmed"],
    ["Department", offer.department || "General"],
    ["Work location", offer.branch || "Corporate Headquarters"],
    ["Expected joining date", dateText(offer.expectedJoinDate)],
    ["Gross monthly salary", money(offer.compensation?.grossMonthly || offer.salary)],
    ["Annual CTC", money(offer.compensation?.ctcAnnual || Number(offer.salary || 0) * 12)],
  ];

  let y = 350;
  document.font("Helvetica-Bold").fontSize(11).fillColor(template.primaryColor).text("Offer details", 54, y);
  y += 24;
  rows.forEach(([label, value], index) => {
    if (index % 2 === 0) document.rect(54, y - 4, 487, 24).fill("#f5f8fc");
    document.font("Helvetica-Bold").fontSize(9).fillColor("#475569").text(label, 66, y + 3, { width: 175 });
    document.font("Helvetica").fontSize(9).fillColor("#111827").text(String(value || "-"), 250, y + 3, { width: 275 });
    y += 24;
  });

  y += 24;
  document.font("Helvetica-Bold").fontSize(11).fillColor(template.primaryColor).text("Terms and conditions", 54, y);
  y += 22;
  document.font("Helvetica").fontSize(9).fillColor("#374151");
  template.terms.forEach((line) => { document.text(`• ${interpolate(line)}`, 66, y, { width: 465 }); y += 18; });

  y += 18;
  document.font("Helvetica").fontSize(10).fillColor("#1f2937").text("Please review and accept this offer through the secure onboarding portal linked in the accompanying email.", 54, y, { width: 487, lineGap: 3 });
  y += 68;
  document.moveTo(54, y).lineTo(210, y).strokeColor("#94a3b8").stroke();
  document.fontSize(9).fillColor("#64748b").text(template.signatoryTitle, 54, y + 8);
  document.font("Helvetica-Bold").fontSize(9).fillColor(template.primaryColor).text(template.signatoryName || companyName || "Clocked", 380, y + 8, { width: 160, align: "right" });

  document.font("Helvetica").fontSize(8).fillColor("#94a3b8").text(interpolate(template.footer), 54, 770, { align: "center", width: 487 });
  document.end();
  return completed;
};

module.exports = { generateOfferLetterPdf };
