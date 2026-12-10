/**
 * "Statement Classic" payslip page: a clean, single-page statement with an employee
 * summary, a highlighted net-pay card, side-by-side earnings/deductions and an
 * amount-in-words line. Draws page 1 only; the caller appends the punch log page.
 */
const STATEMENT_TEMPLATE_KEY = "STATEMENT_CLASSIC";
const STATEMENT_YTD_TEMPLATE_KEY = "STATEMENT_YTD";
const isStatementTemplate = (key) => key === STATEMENT_TEMPLATE_KEY || key === STATEMENT_YTD_TEMPLATE_KEY;
const plainAmount = (value) => Number(value || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function drawStatementPage(doc, { details, logoBuf, signatureBuf, geometry, helpers }) {
  const { PAGE_W, L, R, W } = geometry;
  const { text, formatInr, formatDate } = helpers;
  const template = details.template || {};
  const accent = "#059669"; // green net-pay accent, as in the reference statement
  const ink = "#0f172a";
  const body = "#334155";
  const muted = "#64748b";
  const border = "#e2e8f0";
  const soft = "#f8fafc";
  const showBank = template.showBankDetails ?? true;
  const showPan = template.showPanUan ?? true;
  const showWords = template.showNetSalaryInWords ?? true;
  const showYtd = template.templateKey === STATEMENT_YTD_TEMPLATE_KEY;
  const ytdTotals = details.ytd?.totals || {};
  const money = showYtd ? plainAmount : formatInr;

  let y = 40;

  // ── Header: logo + company on the left, period on the right ──────────
  let textX = L;
  let hasLogo = false;
  if (logoBuf) {
    try {
      doc.image(logoBuf, L, y, { fit: [46, 46], align: "left", valign: "center" });
      textX = L + 58;
      hasLogo = true;
    } catch {
      hasLogo = false;
    }
  }
  const companyName = template.companyName || details.organization?.name || "Company";
  const address = details.organization?.address || "";
  doc.font("Helvetica-Bold").fontSize(15).fillColor(ink);
  text(companyName, textX, y + 2, { width: W - 190 - (textX - L), ellipsis: true });
  doc.font("Helvetica").fontSize(8.5).fillColor(muted);
  if (address) text(address, textX, y + 23, { width: W - 190 - (textX - L), height: 22, lineBreak: true, ellipsis: true });
  if (!hasLogo && !address) y += 0;

  doc.font("Helvetica").fontSize(8.5).fillColor(muted);
  text("Payslip For the Month", R - 180, y + 2, { width: 180, align: "right" });
  doc.font("Helvetica-Bold").fontSize(15).fillColor(ink);
  text(details.period?.periodLabel || "", R - 180, y + 16, { width: 180, align: "right", ellipsis: true });

  y += 62;
  doc.moveTo(L, y).lineTo(R, y).lineWidth(0.6).strokeColor(border).stroke();
  y += 16;

  // ── Employee summary + net pay card ─────────────────────────────────
  doc.font("Helvetica-Bold").fontSize(8).fillColor(muted);
  text("EMPLOYEE SUMMARY", L, y, { characterSpacing: 0.6 });
  y += 16;

  const emp = details.employee || {};
  const payDate = details.governance?.disbursedAt || details.governance?.generatedAt;
  const rows = [
    ["Employee Name", emp.name],
    ["Designation", emp.designation],
    ["Employee ID", emp.employeeCode],
    ["Date of Joining", emp.dateOfJoining ? formatDate(emp.dateOfJoining) : ""],
    ["Pay Period", details.period?.periodLabel],
    ["Pay Date", payDate ? formatDate(payDate) : ""],
  ];
  const cardW = 218;
  const cardX = R - cardW;
  const rowStep = 17;
  rows.forEach(([label, value], index) => {
    const rowY = y + index * rowStep;
    doc.font("Helvetica").fontSize(8.5).fillColor(muted);
    text(label, L, rowY, { width: 96 });
    text(":", L + 98, rowY);
    doc.font("Helvetica-Bold").fontSize(8.5).fillColor(ink);
    text(value || "—", L + 110, rowY, { width: cardX - L - 124, ellipsis: true });
  });

  const cardH = rows.length * rowStep + 2;
  doc.roundedRect(cardX, y - 6, cardW, cardH, 8).fill("#ecfdf5");
  doc.rect(cardX, y - 2, 3, cardH - 8).fill(accent);
  const netSalary = details.totals?.netSalary ?? 0;
  doc.font("Helvetica-Bold").fontSize(19).fillColor(ink);
  text(formatInr(netSalary), cardX + 16, y + 6, { width: cardW - 28, ellipsis: true });
  doc.font("Helvetica").fontSize(8.5).fillColor(muted);
  text("Employee Net Pay", cardX + 16, y + 30);
  doc.moveTo(cardX + 16, y + 48).lineTo(cardX + cardW - 14, y + 48).dash(2, { space: 2 }).lineWidth(0.5).strokeColor("#a7f3d0").stroke().undash();
  const paidDays = Number(details.attendance?.presentDays ?? 0) + Number(details.attendance?.paidLeaveDays ?? 0);
  const lopDays = Number(details.attendance?.unpaidLeaveDays ?? 0);
  [["Paid Days", paidDays], ["LOP Days", lopDays]].forEach(([label, value], index) => {
    const rowY = y + 58 + index * 16;
    doc.font("Helvetica").fontSize(8.5).fillColor(muted);
    text(label, cardX + 16, rowY);
    text(":", cardX + 84, rowY);
    doc.font("Helvetica-Bold").fillColor(ink);
    text(String(value), cardX + 96, rowY);
  });

  y += cardH + 10;
  doc.moveTo(L, y).lineTo(R, y).lineWidth(0.6).strokeColor(border).stroke();
  y += 12;

  // ── Statutory identifiers ───────────────────────────────────────────
  const ids = [];
  if (showPan) {
    ids.push(["PAN", emp.panNumber], ["UAN", emp.uanNumber]);
    if (showYtd) ids.push(["ESI No", emp.esiNumber]);
  }
  if (showBank) {
    ids.push(["Bank A/C", emp.accountNumber], ["IFSC", emp.ifscCode]);
  }
  const visibleIds = ids.filter(([, value]) => value);
  if (visibleIds.length) {
    const idW = W / visibleIds.length;
    visibleIds.forEach(([label, value], index) => {
      const x = L + index * idW;
      doc.font("Helvetica").fontSize(8).fillColor(muted);
      text(`${label} :`, x, y);
      doc.font("Helvetica-Bold").fillColor(ink);
      text(String(value), x + 44, y, { width: idW - 50, ellipsis: true });
    });
    y += 16;
    doc.moveTo(L, y).lineTo(R, y).lineWidth(0.6).strokeColor(border).stroke();
  }
  y += 14;

  // ── Earnings | Deductions ───────────────────────────────────────────
  const earnings = details.earnings || [];
  const deductions = details.deductions || [];
  const count = Math.max(earnings.length, deductions.length, 4);
  const rowH = count > 14 ? 17 : 22;
  const headH = 26;
  const totalH = 28;
  const tableH = headH + count * rowH + totalH;
  const halfW = W / 2;

  doc.roundedRect(L, y, W, tableH, 6).lineWidth(0.7).strokeColor(border).stroke();
  doc.save().roundedRect(L, y, W, headH, 6).clip();
  doc.rect(L, y, W, headH).fill(soft);
  doc.restore();
  doc.moveTo(L + halfW, y).lineTo(L + halfW, y + tableH).lineWidth(0.7).strokeColor(border).stroke();
  doc.moveTo(L, y + headH).lineTo(R, y + headH).lineWidth(0.7).strokeColor(border).stroke();

  const heads = [["EARNINGS", L], ["DEDUCTIONS", L + halfW]];
  // With YTD each half has two number columns: AMOUNT then YTD (right-aligned).
  const ytdRight = (x) => x + halfW - 10;
  const amountRight = (x) => (showYtd ? x + halfW - 82 : x + halfW - 12);
  const numW = showYtd ? 66 : halfW - 12;
  heads.forEach(([label, x]) => {
    doc.font("Helvetica-Bold").fontSize(8).fillColor(muted);
    text(label, x + 12, y + 9, { characterSpacing: 0.5 });
    text(showYtd ? "AMOUNT" : "AMOUNT", amountRight(x) - numW, y + 9, { width: numW, align: "right", characterSpacing: 0.5 });
    if (showYtd) text("YTD", ytdRight(x) - 66, y + 9, { width: 66, align: "right", characterSpacing: 0.5 });
  });

  for (let i = 0; i < count; i += 1) {
    const rowY = y + headH + i * rowH + (rowH - 9) / 2;
    const earn = earnings[i];
    const ded = deductions[i];
    [[earn, L], [ded, L + halfW]].forEach(([line, x]) => {
      if (!line) return;
      doc.font("Helvetica").fontSize(showYtd ? 8 : 8.5).fillColor(ink);
      text(line.label, x + 12, rowY, { width: showYtd ? halfW - 170 : halfW - 100, ellipsis: true, height: showYtd ? 10 : undefined });
      doc.font("Helvetica-Bold");
      text(money(line.amount), amountRight(x) - numW, rowY, { width: numW, align: "right" });
      if (showYtd) {
        doc.font("Helvetica").fillColor(body);
        text(money(line.ytd ?? line.amount), ytdRight(x) - 66, rowY, { width: 66, align: "right" });
      }
    });
  }

  const totalY = y + tableH - totalH;
  doc.moveTo(L, totalY).lineTo(R, totalY).lineWidth(0.7).strokeColor(border).stroke();
  const gross = details.totals?.grossSalary ?? 0;
  const totalDeductions = details.totals?.totalDeductions ?? 0;
  doc.font("Helvetica-Bold").fontSize(8.5).fillColor(ink);
  text("Gross Earnings", L + 12, totalY + 10);
  text(money(gross), amountRight(L) - numW, totalY + 10, { width: numW, align: "right" });
  text("Total Deductions", L + halfW + 12, totalY + 10);
  text(money(totalDeductions), amountRight(L + halfW) - numW, totalY + 10, { width: numW, align: "right" });
  if (showYtd) {
    doc.font("Helvetica").fillColor(body);
    text(money(ytdTotals.grossSalary ?? gross), ytdRight(L) - 66, totalY + 10, { width: 66, align: "right" });
    text(money(ytdTotals.totalDeductions ?? totalDeductions), ytdRight(L + halfW) - 66, totalY + 10, { width: 66, align: "right" });
  }

  y += tableH + 16;

  // ── Total net payable ───────────────────────────────────────────────
  const netH = 40;
  doc.roundedRect(L, y, W, netH, 6).lineWidth(0.7).strokeColor(border).stroke();
  doc.font("Helvetica-Bold").fontSize(9.5).fillColor(ink);
  text("TOTAL NET PAYABLE", L + 14, y + 9);
  doc.font("Helvetica").fontSize(7.5).fillColor(muted);
  text(Number(details.totals?.reimbursements || 0) > 0 ? "Gross Earnings - Total Deductions + Reimbursements" : "Gross Earnings - Total Deductions", L + 14, y + 23);
  const netBoxW = 150;
  doc.save().roundedRect(R - netBoxW, y, netBoxW, netH, 6).clip();
  doc.rect(R - netBoxW, y, netBoxW, netH).fill("#ecfdf5");
  doc.restore();
  doc.font("Helvetica-Bold").fontSize(12).fillColor(ink);
  text(formatInr(netSalary), R - netBoxW, y + 14, { width: netBoxW - 14, align: "right" });
  y += netH + 12;

  if (showWords && details.totals?.netSalaryInWords) {
    const words = String(details.totals.netSalaryInWords);
    doc.font("Helvetica-Bold").fontSize(8).fillColor(body);
    const wordsW = Math.min(W - 90, doc.widthOfString(words));
    text(words, R - wordsW, y, { width: wordsW + 2, ellipsis: true });
    doc.font("Helvetica").fillColor(muted);
    text("Amount In Words :", R - wordsW - 86, y, { width: 82, align: "right" });
    y += 18;
  }

  // ── Signature + declaration ─────────────────────────────────────────
  y += 6;
  if (signatureBuf) {
    try { doc.image(signatureBuf, R - 120, y, { fit: [100, 26], align: "center", valign: "center" }); } catch { /* text signature below */ }
  }
  if (template.signatoryName) {
    doc.moveTo(R - 140, y + 32).lineTo(R, y + 32).lineWidth(0.5).strokeColor(muted).stroke();
    doc.font("Helvetica-Bold").fontSize(8).fillColor(ink);
    text(template.signatoryName, R - 140, y + 36, { width: 140, align: "center", ellipsis: true });
    doc.font("Helvetica").fontSize(7).fillColor(muted);
    text(template.signatoryTitle || "", R - 140, y + 47, { width: 140, align: "center", ellipsis: true });
    y += 62;
  }
  doc.moveTo(L, y).lineTo(R, y).lineWidth(0.5).strokeColor(border).dash(2, { space: 2 }).stroke().undash();
  doc.font("Helvetica").fontSize(7.5).fillColor(muted);
  text(
    template.declarationText || "This document has been automatically generated; therefore, a signature is not required.",
    L, y + 10, { width: W, align: "center" },
  );
  void PAGE_W;
}

module.exports = { drawStatementPage, STATEMENT_TEMPLATE_KEY, STATEMENT_YTD_TEMPLATE_KEY, isStatementTemplate };
