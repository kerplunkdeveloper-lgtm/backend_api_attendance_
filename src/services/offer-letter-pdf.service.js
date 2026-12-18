const PDFDocument = require("pdfkit");
const { PDFDocument: EditablePdfDocument, rgb, StandardFonts } = require("pdf-lib");
const { DEFAULT_OFFER_LETTER_TEMPLATE, normalizeOfferLetterTemplate } = require("../utils/offerLetterTemplate");
const { getFileContent } = require("../config/s3");

const PAGE_W = 595.28;
const PAGE_H = 841.89;
const MM = 72 / 25.4;

const money = (value) => {
  const amount = Number(value || 0);
  return `INR ${amount.toLocaleString("en-IN")}`;
};
const plainNumber = (value) => Number(value || 0).toLocaleString("en-IN");

const dateText = (value) => {
  if (!value) return "To be confirmed";
  return new Date(value).toLocaleDateString("en-IN", {
    day: "2-digit",
    month: "long",
    year: "numeric",
  });
};

const fetchBuffer = async (url, expectedType) => {
  if (!/^https:\/\/[^\s"'<>]+$/i.test(String(url || ""))) return null;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!response.ok) return null;
    const type = response.headers.get("content-type") || "";
    if (expectedType && !type.startsWith(expectedType)) return null;
    return Buffer.from(await response.arrayBuffer());
  } catch {
    return null;
  }
};

const fetchLogo = (logoUrl) => fetchBuffer(logoUrl, "image/");

/** Loads a stored image reference. A missing or unreadable file is skipped, so an old offer never fails to render. */
const loadStoredBuffer = async (reference, organizationId) => {
  const ref = String(reference || "");
  if (!ref) return null;
  try {
    if (ref.startsWith("s3://")) return (await getFileContent(ref.replace(/^s3:\/\/[^/]+\//, ""), organizationId)).buffer;
    return await fetchBuffer(ref);
  } catch {
    return null;
  }
};

const loadStoredFile = async (file, organizationId) => {
  if (!file) return null;
  try {
    if (file.provider === "s3" && file.key) return (await getFileContent(file.key, organizationId)).buffer;
    if (file.url) return await fetchBuffer(file.url);
  } catch { /* fall through */ }
  return null;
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
    offerdate: "offerDate",
    date: "offerDate",
  };
  return interpolateTemplate(`{{${aliases[normalized] || key}}}`, offer, companyName);
};
const pdfColor = (value) => {
  const hex = String(value || "#111827").replace("#", "");
  return rgb(parseInt(hex.slice(0, 2), 16) / 255, parseInt(hex.slice(2, 4), 16) / 255, parseInt(hex.slice(4, 6), 16) / 255);
};

const generateFromUploadedTemplate = async ({ offer, companyName, template }) => {
  const pdf = await loadStoredFile({ ...template.pdf }, offer.organizationId);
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
  const page = document.addPage([PAGE_W, PAGE_H]);
  const regular = StandardFonts.Helvetica;
  const bold = StandardFonts.HelveticaBold;
  const accent = pdfColor(offer.template?.primaryColor || "#163b8f");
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
  .replaceAll("{{candidateFirstName}}", String(offer.candidateName || "Candidate").split(/\s+/)[0])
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
  .replaceAll("{{annualCtcNumber}}", plainNumber(offer.compensation?.ctcAnnual || Number(offer.salary || 0) * 12))
  .replaceAll("{{monthlyCtcNumber}}", plainNumber(offer.compensation?.grossMonthly || offer.salary))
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
  .replaceAll("{{offerDate}}", dateText(offer.issuedDate))
  .replaceAll("{{referenceNo}}", offer.referenceNo || "WP-OFFER");

// A placeholder the system does not know prints as nothing, never as raw {{text}}.
const withoutUnknownPlaceholders = (text) => String(text || "").replace(/\{\{\s*[a-zA-Z0-9_]+\s*\}\}/g, "");

/** Puts the uploaded PDF's first page behind every page of the generated letter. */
const mergeOverLetterheadPdf = async (contentPdf, letterheadPdf) => {
  const output = await EditablePdfDocument.create();
  const letterhead = await EditablePdfDocument.load(letterheadPdf, { ignoreEncryption: true });
  const content = await EditablePdfDocument.load(contentPdf);
  const [background] = await output.embedPdf(letterhead, [0]);
  const pages = await output.embedPdf(content, content.getPageIndices());
  for (const contentPage of pages) {
    const page = output.addPage([PAGE_W, PAGE_H]);
    page.drawPage(background, { x: 0, y: 0, width: PAGE_W, height: PAGE_H });
    page.drawPage(contentPage, { x: 0, y: 0 });
  }
  return Buffer.from(await output.save());
};

const generateBuiltInLetter = async ({ offer, companyName, companyLogoUrl, template }) => {
  const organizationId = offer.organizationId;
  const fill = (text) => withoutUnknownPlaceholders(interpolateTemplate(text, offer, companyName));
  const [backgroundBuf, headerBuf, footerBuf, signatureBuf, stampBuf, letterheadPdf] = await Promise.all([
    loadStoredBuffer(template.backgroundImageUrl, organizationId),
    loadStoredBuffer(template.headerImageUrl, organizationId),
    loadStoredBuffer(template.footerImageUrl, organizationId),
    loadStoredBuffer(template.signatureImageUrl, organizationId),
    loadStoredBuffer(template.stampImageUrl, organizationId),
    loadStoredFile(template.letterheadPdf, organizationId),
  ]);
  const logoBuf = template.standardHeader ? await fetchLogo(companyLogoUrl) : null;

  const sans = template.fontFamily !== "SERIF";
  const fonts = sans
    ? { regular: "Helvetica", bold: "Helvetica-Bold", italic: "Helvetica-Oblique" }
    : { regular: "Times-Roman", bold: "Times-Bold", italic: "Times-Italic" };
  const size = template.fontSizePt || 10.5;
  const lineGap = Math.max(1.5, size * 0.22);
  const accent = template.primaryColor;
  const side = template.marginSideMm * MM;
  const bodyWidth = PAGE_W - side * 2;

  // Header and footer strips are laid out at full page width; their height follows the image.
  const measure = (buffer, doc) => {
    if (!buffer) return null;
    try {
      const image = doc.openImage(buffer);
      return { buffer, height: Math.min(PAGE_H / 3, (PAGE_W * image.height) / Math.max(1, image.width)) };
    } catch { return null; }
  };
  const probe = new PDFDocument({ size: "A4" });
  probe.on("data", () => {});
  const header = measure(headerBuf, probe);
  const footerImage = measure(footerBuf, probe);
  const backgroundImage = backgroundBuf ? (() => { try { probe.openImage(backgroundBuf); return backgroundBuf; } catch { return null; } })() : null;
  const signature = signatureBuf ? (() => { try { probe.openImage(signatureBuf); return signatureBuf; } catch { return null; } })() : null;
  const stamp = stampBuf ? (() => { try { probe.openImage(stampBuf); return stampBuf; } catch { return null; } })() : null;
  const logo = logoBuf ? (() => { try { probe.openImage(logoBuf); return logoBuf; } catch { return null; } })() : null;
  probe.end();

  // The footer note is left out when a letterhead design already carries the footer area.
  const hasFootnote = Boolean(template.footer) && !footerImage && !backgroundImage && !letterheadPdf;
  const footerReserve = footerImage ? footerImage.height : hasFootnote ? 26 : 0;
  const topFirst = (header ? header.height : 0) + template.marginTopMm * MM;
  const topLater = (header && template.headerPages === "ALL" ? header.height : 0) + template.marginTopMm * MM;
  const bottom = footerReserve + template.marginBottomMm * MM + (template.showPageNumbers ? 10 : 0);

  const document = new PDFDocument({
    size: "A4",
    bufferPages: true,
    margins: { top: topFirst, bottom, left: side, right: side },
    info: { Title: `Offer Letter - ${offer.candidateName}`, Author: companyName || "Clocked", Subject: "Employment Offer Letter" },
  });
  const chunks = [];
  document.on("data", (chunk) => chunks.push(chunk));
  const completed = new Promise((resolve, reject) => {
    document.on("end", () => resolve(Buffer.concat(chunks)));
    document.on("error", reject);
  });

  const decorate = (first) => {
    if (backgroundImage) document.image(backgroundImage, 0, 0, { width: PAGE_W, height: PAGE_H });
    if (header && (first || template.headerPages === "ALL")) document.image(header.buffer, 0, 0, { width: PAGE_W, height: header.height });
    if (footerImage && template.footerPages === "ALL") document.image(footerImage.buffer, 0, PAGE_H - footerImage.height, { width: PAGE_W, height: footerImage.height });
  };
  document.on("pageAdded", () => {
    decorate(false);
    document.page.margins.top = topLater;
    document.x = side;
    document.y = topLater;
  });
  decorate(true);

  const maxY = () => document.page.height - document.page.margins.bottom;
  const ensureSpace = (needed) => { if (document.y + needed > maxY()) document.addPage(); };
  const write = (text, options = {}) => document.text(text, side, undefined, { width: bodyWidth, lineGap, ...options });
  const paragraph = (text, options = {}) => {
    document.font(fonts.regular).fontSize(size).fillColor("#1f2937");
    write(fill(text), { align: "justify", ...options });
    document.moveDown(0.7);
  };
  const heading = (text) => {
    ensureSpace(size * 4);
    document.font(fonts.bold).fontSize(size + 0.5).fillColor("#0f172a");
    write(fill(text));
    document.moveDown(0.25);
  };

  // Company details at the top, from the company profile.
  if (template.standardHeader) {
    const top = document.y;
    let textX = side;
    if (logo) {
      try { document.image(logo, side, top, { fit: [150, 48] }); textX = side; } catch { /* name stays */ }
    }
    const nameY = logo ? top + 54 : top;
    document.font(fonts.bold).fontSize(17).fillColor(accent).text(companyName || "Clocked", textX, nameY, { width: bodyWidth });
    if (offer.companyAddress && offer.companyAddress !== "Company address not configured") {
      document.font(fonts.regular).fontSize(8.5).fillColor("#64748b").text(offer.companyAddress, textX, undefined, { width: bodyWidth });
    }
    document.moveDown(0.5);
    const ruleY = document.y;
    document.moveTo(side, ruleY).lineTo(PAGE_W - side, ruleY).lineWidth(0.8).strokeColor("#dbe4f0").stroke();
    document.y = ruleY + 14;
  }

  const custom = template.layout === "CUSTOM";
  if (template.showTitle && template.title) {
    document.font(fonts.bold).fontSize(size + 5).fillColor(custom ? "#0f172a" : accent);
    write(fill(template.title), { align: "center" });
    document.moveDown(0.3);
  }
  if (!custom) {
    document.font(fonts.regular).fontSize(8.5).fillColor("#64748b");
    write(`Reference: ${offer.referenceNo || "WP-OFFER"}  |  Issued: ${dateText(offer.issuedDate)}`, { align: "center" });
    document.moveDown(1);
  } else if (template.showDate && template.dateLine) {
    document.font(fonts.regular).fontSize(size - 0.5).fillColor("#475569");
    write(fill(template.dateLine), { align: "right" });
    document.moveDown(1);
  }

  const detailsTable = () => {
    const rows = [
      ["Candidate", offer.candidateName],
      ["Designation", offer.designation || "To be confirmed"],
      ["Department", offer.department || "General"],
      ["Work location", offer.branch || "Corporate Headquarters"],
      ["Expected joining date", dateText(offer.expectedJoinDate)],
      ["Gross monthly salary", money(offer.compensation?.grossMonthly || offer.salary)],
      ["Annual CTC", money(offer.compensation?.ctcAnnual || Number(offer.salary || 0) * 12)],
    ];
    ensureSpace(24 * (rows.length + 1));
    document.font(fonts.bold).fontSize(size + 0.5).fillColor(accent);
    write("Offer details");
    document.moveDown(0.3);
    rows.forEach(([label, value], index) => {
      const y = document.y;
      if (index % 2 === 0) document.rect(side, y - 4, bodyWidth, 22).fill("#f5f8fc");
      document.font(fonts.bold).fontSize(9).fillColor("#475569").text(label, side + 10, y + 2, { width: 170, lineBreak: false });
      document.font(fonts.regular).fontSize(9).fillColor("#111827").text(String(value || "-"), side + 190, y + 2, { width: bodyWidth - 200, lineBreak: false });
      document.y = y + 22;
    });
    document.moveDown(0.8);
  };

  if (!custom) {
    paragraph(template.greeting, { align: "left" });
    paragraph(template.introduction);
    if (template.includeDetailsTable) detailsTable();
    heading("Terms and conditions");
    document.font(fonts.regular).fontSize(size - 1).fillColor("#374151");
    document.list(template.terms.map(fill), side + 6, document.y, { width: bodyWidth - 6, bulletRadius: 1.6, textIndent: 12, lineGap: lineGap - 0.5 });
    document.moveDown(0.8);
    paragraph("Please review and accept this offer through the secure onboarding portal linked in the accompanying email.", { align: "left" });
  } else {
    if (template.includeDetailsTable) detailsTable();
    let index = 0;
    const blocks = template.blocks;
    while (index < blocks.length) {
      const block = blocks[index];
      if (block.type === "pagebreak") { document.addPage(); index += 1; continue; }
      if (block.type === "spacer") { document.moveDown(1); index += 1; continue; }
      if (block.type === "heading") { heading(block.text); index += 1; continue; }
      if (block.type === "bullet") {
        const items = [];
        while (index < blocks.length && blocks[index].type === "bullet") { items.push(fill(blocks[index].text)); index += 1; }
        document.font(fonts.regular).fontSize(size).fillColor("#1f2937");
        document.list(items, side + 6, document.y, { width: bodyWidth - 6, bulletRadius: 1.6, textIndent: 12, lineGap, paragraphGap: 2 });
        document.moveDown(0.7);
        continue;
      }
      paragraph(block.text);
      index += 1;
    }
  }

  // Closing and signature
  const signatureNeeded = 120 + (signature || stamp ? 40 : 0);
  ensureSpace(signatureNeeded);
  document.moveDown(0.6);
  if (template.closingText) {
    document.font(fonts.regular).fontSize(size).fillColor("#1f2937");
    write(fill(template.closingText), { align: "left" });
  }
  const signY = document.y + 4;
  if (signature) { try { document.image(signature, side, signY, { fit: [130, 44] }); } catch { /* optional */ } }
  if (stamp) { try { document.image(stamp, side + 150, signY - 2, { fit: [54, 54] }); } catch { /* optional */ } }
  document.y = signY + (signature || stamp ? 52 : 26);
  document.font(fonts.bold).fontSize(size).fillColor("#0f172a");
  write(template.signatoryName || (template.showCompanyUnderSignature ? "" : companyName || "Clocked"), { align: "left" });
  if (template.signatoryTitle) { document.font(fonts.regular).fontSize(size - 0.5).fillColor("#475569"); write(fill(template.signatoryTitle), { align: "left" }); }
  if (template.showCompanyUnderSignature) { document.font(fonts.regular).fontSize(size - 0.5).fillColor("#475569"); write(companyName || "Clocked", { align: "left" }); }

  // Candidate acceptance
  if (template.acceptanceEnabled && template.acceptanceText) {
    ensureSpace(130);
    document.moveDown(1.6);
    document.font(fonts.regular).fontSize(size - 0.5).fillColor("#1f2937");
    write(fill(template.acceptanceText), { align: "left" });
    document.moveDown(2.2);
    const lineY = document.y;
    document.font(fonts.regular).fontSize(size).fillColor("#475569");
    document.text("Signature:", side, lineY, { lineBreak: false });
    document.moveTo(side + 62, lineY + size).lineTo(side + 250, lineY + size).lineWidth(0.6).strokeColor("#94a3b8").stroke();
    document.text("Date:", side + 290, lineY, { lineBreak: false });
    document.moveTo(side + 322, lineY + size).lineTo(PAGE_W - side, lineY + size).lineWidth(0.6).strokeColor("#94a3b8").stroke();
    document.y = lineY + size + 6;
  }

  // Footer pieces that depend on the final page count.
  const range = document.bufferedPageRange();
  for (let i = 0; i < range.count; i += 1) {
    document.switchToPage(range.start + i);
    const last = i === range.count - 1;
    const savedBottom = document.page.margins.bottom;
    document.page.margins.bottom = 0; // text below the content area must not trigger a new page
    const showsFooterImage = footerImage && (template.footerPages === "ALL" || last);
    if (footerImage && template.footerPages === "LAST" && last) document.image(footerImage.buffer, 0, PAGE_H - footerImage.height, { width: PAGE_W, height: footerImage.height });
    if (hasFootnote) {
      document.font(fonts.regular).fontSize(7.5).fillColor("#94a3b8").text(fill(template.footer), side, PAGE_H - 34, { width: bodyWidth, align: "center", lineBreak: false });
    }
    if (template.showPageNumbers) {
      const y = showsFooterImage ? PAGE_H - footerImage.height - 14 : PAGE_H - 22;
      document.font(fonts.regular).fontSize(7.5).fillColor("#94a3b8").text(`Page ${i + 1} of ${range.count}`, side, y, { width: bodyWidth, align: "right", lineBreak: false });
    }
    document.page.margins.bottom = savedBottom;
  }

  document.end();
  const generated = await completed;
  if (letterheadPdf) {
    try { return await mergeOverLetterheadPdf(generated, letterheadPdf); } catch { return generated; }
  }
  return generated;
};

const generateOfferLetterPdf = async ({ offer, companyName, companyLogoUrl }) => {
  const template = normalizeOfferLetterTemplate(offer.template || DEFAULT_OFFER_LETTER_TEMPLATE);
  if (template.pdf) {
    const uploadedPdf = await generateFromUploadedTemplate({ offer, companyName, template });
    if (uploadedPdf) return uploadedPdf;
  }
  return generateBuiltInLetter({ offer, companyName, companyLogoUrl, template });
};

module.exports = { generateOfferLetterPdf };
