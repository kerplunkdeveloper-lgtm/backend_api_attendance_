const PDFDocument = require("pdfkit");
const { drawStatementPage, STATEMENT_TEMPLATE_KEY } = require("./payslip-statement-pdf");

const formatInr = (value) => {
  const n = Number(value || 0);
  const formatted = Math.abs(n).toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${n < 0 ? "- " : ""}INR ${formatted}`;
};

const formatDate = (value) => {
  if (!value) return "N/A";
  return new Date(value).toLocaleDateString("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
};

const fetchLogo = async (logoUrl) => {
  const dataMatch = String(logoUrl || "").match(/^data:image\/[^;]+;base64,(.+)$/i);
  if (dataMatch) {
    try { return Buffer.from(dataMatch[1], "base64"); } catch { return null; }
  }
  if (!/^https?:\/\/[^\s"'<>]+$/i.test(String(logoUrl || ""))) return null;
  try {
    const res = await fetch(logoUrl);
    if (!res.ok) return null;
    const type = res.headers.get("content-type") || "";
    // Some object stores return a generic binary content type for uploaded
    // assets; PDFKit can still validate/decode the image bytes.
    if (!type.startsWith("image/") && type !== "application/octet-stream") return null;
    return Buffer.from(await res.arrayBuffer());
  } catch {
    return null;
  }
};

/**
 * Generates an executive A4 Payslip PDF using PDFKit
 * @param {object} details - Complete payslip details object from payrollService.getPayslipDetails
 * @returns {Promise<Buffer>}
 */
async function generatePayslipPdf(details) {
  return new Promise(async (resolve, reject) => {
    const PAGE_W = 595.28;
    const PAGE_H = 841.89;
    const M = 36; // 36pt margins
    const L = M;
    const R = PAGE_W - M;
    const W = R - L;

    // Palette
    const primaryColor = details.template?.primaryColor || "#4338ca";
    const C = {
      primary: primaryColor,
      ink: "#0f172a",
      body: "#334155",
      muted: "#64748b",
      border: "#e2e8f0",
      softBg: "#f8fafc",
      success: "#059669",
      successBg: "#ecfdf5",
      danger: "#dc2626",
      dangerBg: "#fef2f2",
      headerText: "#ffffff",
    };

    // Keep the downloadable PDF consistent with the on-screen payslip template.
    const showBank = details.template?.showBankDetails ?? true;
    const showPan = details.template?.showPanUan ?? true;
    const showAttendance = details.template?.showAttendanceSummary ?? true;
    const showWords = details.template?.showNetSalaryInWords ?? true;

    const doc = new PDFDocument({
      size: "A4",
      margin: 0,
      info: {
        Title: `Payslip - ${details.employee?.name || "Employee"} - ${details.period?.periodLabel || ""}`,
        Author: details.organization?.name || "Clocked",
        Subject: "Monthly Salary Payslip",
      },
    });

    const chunks = [];
    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const text = (val, x, y, opts = {}) =>
      doc.text(String(val ?? ""), x, y, { lineBreak: false, ...opts });

    // Prefer the payslip template asset (it is already resolved to a signed URL
    // by payroll.service), then fall back to the organization asset.
    let logoBuf = null;
    const logoUrl = details.template?.logoUrl || details.organization?.logoUrl;
    if (logoUrl) {
      logoBuf = await fetchLogo(logoUrl);
    }

    let signatureBuf = null;
    if (details.template?.signatureImageUrl) {
      signatureBuf = await fetchLogo(details.template.signatureImageUrl);
    }

    const useStatementLayout = details.template?.templateKey === STATEMENT_TEMPLATE_KEY;

    // Pages 1 of the default layouts. Wrapped so a template can swap in its own first page.
    const drawStandardPage = () => {
    // ── 1. Top Header Banner ──────────────────────────────────────────
    doc.rect(0, 0, PAGE_W, 90).fill(C.primary);

    let orgX = L;
    const headerRightW = 178;
    const headerLeftW = W - headerRightW - 18;
    if (logoBuf) {
      try {
        // White tile keeps transparent/dark logos readable on the brand banner.
        doc.roundedRect(L, 18, 54, 54, 12).fill("#ffffff");
        doc.image(logoBuf, L + 5, 23, { fit: [44, 44], align: "center", valign: "center" });
        orgX = L + 62;
      } catch {
        // Logo decoding fallback
        logoBuf = null;
      }
    }

    if (!logoBuf) {
      doc.roundedRect(L, 18, 54, 54, 12).fill("#ffffff");
      doc.font("Helvetica-Bold").fontSize(20).fillColor(C.primary);
      text(String(details.organization?.name || "C").trim().charAt(0).toUpperCase(), L, 34, { width: 54, align: "center" });
      orgX = L + 62;
    }

    const orgName = details.template?.companyName || details.organization?.name || "Clocked Enterprise";
    doc.font("Helvetica-Bold").fontSize(16).fillColor("#ffffff");
    text(orgName, orgX, 22, { width: headerLeftW - (orgX - L), ellipsis: true });

    doc.font("Helvetica").fontSize(8.5).fillColor("#e0e7ff");
    const address = details.organization?.address || "Corporate Campus";
    // Allow up to two address lines, then place the tax id below whatever
    // height the address really used so the two can never overlap.
    const addrW = headerLeftW - (orgX - L);
    const addrH = Math.min(doc.heightOfString(address, { width: addrW }), 22);
    text(address, orgX, 42, { width: addrW, height: 22, lineBreak: true, ellipsis: true });

    if (details.organization?.taxIdentifierValue) {
      text(
        `${details.organization.taxIdentifierLabel || "Tax ID"}: ${details.organization.taxIdentifierValue}`,
        orgX,
        42 + addrH + 4,
        { width: addrW, ellipsis: true }
      );
    }

    // Top Right: Payslip Title & Period
    doc.font("Helvetica-Bold").fontSize(14).fillColor("#ffffff");
    text("SALARY PAYSLIP", R - headerRightW, 22, { width: headerRightW, align: "right" });

    doc.font("Helvetica").fontSize(10).fillColor("#e0e7ff");
    text(details.period?.periodLabel || "Monthly Pay", R - headerRightW, 40, { width: headerRightW, align: "right" });

    doc.font("Helvetica").fontSize(8).fillColor("#c7d2fe");
    text(`Ref: ${details.referenceNo || "WP-PAY"}`, R - headerRightW, 56, { width: headerRightW, align: "right" });

    // ── 2. Status & Reference Pill ──────────────────────────────────
    let curY = 100;
    const status = String(details.governance?.status || "APPROVED").toUpperCase();
    const isPaid = status === "PAID" || status === "DISBURSED";
    const pillBg = isPaid ? C.successBg : "#fef3c7";
    const pillTextColor = isPaid ? C.success : "#d97706";

    // Size the pill to its label (e.g. "PENDING APPROVAL") instead of a fixed width.
    const statusLabel = status.replace(/_/g, " ");
    doc.font("Helvetica-Bold").fontSize(8);
    const pillW = Math.ceil(doc.widthOfString(statusLabel, { characterSpacing: 0.8 })) + 24;
    doc.roundedRect(R - pillW, curY, pillW, 18, 9).fill(pillBg);
    doc.fillColor(pillTextColor);
    text(statusLabel, R - pillW, curY + 5, { width: pillW, align: "center", characterSpacing: 0.8 });

    doc.font("Helvetica").fontSize(8.5).fillColor(C.muted);
    text(
      `Issue Date: ${formatDate(details.governance?.generatedAt || details.governance?.disbursedAt)}`,
      L,
      curY + 4
    );

    curY += 28;

    // ── 3. Employee Info Card ───────────────────────────────────────
    doc.roundedRect(L, curY, W, 84, 8).fillAndStroke(C.softBg, C.border);

    const infoInnerW = W - 28;
    const infoColW = infoInnerW / 4;
    const col1X = L + 14;
    const col2X = col1X + infoColW;
    const col3X = col2X + infoColW;
    const col4X = col3X + infoColW;

    const rowY1 = curY + 10;
    const rowY2 = curY + 34;
    const rowY3 = curY + 58;

    const infoCell = (label, val, x, y, maxW = infoColW - 8) => {
      doc.font("Helvetica-Bold").fontSize(7).fillColor(C.muted);
      text(label.toUpperCase(), x, y);
      doc.font("Helvetica-Bold").fontSize(8.5).fillColor(C.ink);
      text(val || "—", x, y + 10, { width: maxW, ellipsis: true });
    };

    infoCell("Employee Name", details.employee?.name, col1X, rowY1);
    infoCell("Employee Code", details.employee?.employeeCode, col2X, rowY1);
    infoCell("Designation", details.employee?.designation, col3X, rowY1);
    infoCell("Department", details.employee?.department, col4X, rowY1);

    infoCell("Branch / Location", details.employee?.branch, col1X, rowY2);
    infoCell("Date of Joining", formatDate(details.employee?.dateOfJoining), col2X, rowY2);

    if (showBank) {
      infoCell("Bank Name", details.employee?.bankName, col1X, rowY3);
      infoCell("Bank Account No", details.employee?.accountNumber, col2X, rowY3);
      infoCell("IFSC Code", details.employee?.ifscCode, col3X, rowY3);
    }
    if (showPan) {
      infoCell("PAN Number", details.employee?.panNumber, col3X, rowY2);
      infoCell("UAN / PF No", details.employee?.uanNumber, col4X, rowY2);
    }
    infoCell("Working Days", `${details.attendance?.workingDays || 0} Days`, col4X, rowY3);

    if (!showBank && !showPan) {
      infoCell("Payroll Period", details.period?.periodLabel, col1X, rowY3);
    }

    curY += 94;

    // ── 4. Attendance & Leaves Performance Strip ─────────────────────
    const attH = 34;
    if (showAttendance) {
      doc.roundedRect(L, curY, W, attH, 6).fillAndStroke("#ffffff", C.border);

    const attCols = 8;
    const attColW = W / attCols;
    const lateMinutes = Number(details.attendance?.lateMinutes || 0);
    const shortfallMinutes = Number(details.attendance?.shortfallMinutes || 0);
    const shortHoursDays = Number(details.attendance?.shortHoursDays || 0);
    const minutesLabel = (minutes) => `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
    const attItems = [
      { label: "Working Days", val: details.attendance?.workingDays ?? 0, color: C.ink },
      { label: "Present Days", val: details.attendance?.presentDays ?? 0, color: C.success },
      { label: "Paid Leaves", val: details.attendance?.paidLeaveDays ?? 0, color: C.primary },
      { label: "Loss of Pay (LOP)", val: details.attendance?.unpaidLeaveDays ?? 0, color: C.danger },
      { label: "Late (count / time)", val: `${details.attendance?.lateCount ?? 0} / ${minutesLabel(lateMinutes)}`, color: "#ea580c" },
      { label: "Short Hours", val: `${shortHoursDays}d / ${minutesLabel(shortfallMinutes)}`, color: "#7c3aed" },
      { label: "Permission Hrs", val: `${details.attendance?.permissionHours ?? 0}h`, color: C.body },
      { label: "Overtime Hrs", val: `${details.attendance?.overtimeHours ?? 0}h`, color: C.primary },
    ];

    attItems.forEach((item, idx) => {
      const bx = L + idx * attColW;
      doc.font("Helvetica").fontSize(7).fillColor(C.muted);
      text(item.label, bx, curY + 6, { width: attColW, align: "center" });
      doc.font("Helvetica-Bold").fontSize(9.5).fillColor(item.color);
      text(String(item.val), bx, curY + 18, { width: attColW, align: "center" });

      if (idx < attCols - 1) {
        doc.moveTo(bx + attColW, curY + 5).lineTo(bx + attColW, curY + attH - 5).strokeColor(C.border).stroke();
      }
    });
    }

    curY += showAttendance ? attH + 12 : 12;

    const shootSettlements = Array.isArray(details.shootSettlements) ? details.shootSettlements : [];
    if (shootSettlements.length) {
      const shootH = 30 + shootSettlements.length * 18;
      doc.roundedRect(L, curY, W, shootH, 6).fillAndStroke("#faf5ff", "#ddd6fe");
      doc.font("Helvetica-Bold").fontSize(8).fillColor("#6d28d9");
      text("SHOOT SETTLEMENT — INCLUDED IN PAYROLL", L + 10, curY + 8);
      shootSettlements.forEach((shoot, index) => {
        const rowY = curY + 21 + index * 18;
        const claims = Math.max(0, Number(shoot.approvedAllowanceAmount || 0) - Number(shoot.travelAllowanceAmount || 0)) + Number(shoot.approvedExpenseAmount || 0);
        doc.font("Helvetica").fontSize(7.5).fillColor(C.body);
        text(`${shoot.shootName || "Shoot"} · ${Number(shoot.approvedShootMinutes || 0) / 60}h shoot · ${Number(shoot.travelMinutes || 0) / 60}h travel · allowance ${formatInr(shoot.travelAllowanceAmount || 0)}`, L + 10, rowY, { width: W - 150, ellipsis: true });
        text(`Other claims ${formatInr(claims)}`, L, rowY, { width: W - 10, align: "right" });
      });
      curY += shootH + 12;
    }

    // ── 5. Side-by-Side: Earnings vs Deductions ──────────────────────
    doc.font("Helvetica-Bold").fontSize(8).fillColor(C.body);
    const monthlyBasic = details.totals?.configuredBaseSalary;
    text(`Monthly Basic: ${monthlyBasic == null ? "-" : formatInr(monthlyBasic)}`, L, curY);
    curY += 16;
    const colGap = 12;
    const tableW = (W - colGap) / 2;
    const earningsX = L;
    const deductionsX = L + tableW + colGap;

    const earningsList = details.earnings || [];
    const deductionsList = details.deductions || [];
    const maxRows = Math.max(earningsList.length, deductionsList.length, 6);
    const rowH = 19;
    const tableH = 26 + maxRows * rowH + 26; // Header + Rows + Total Bar

    // Left Box: Earnings
    doc.roundedRect(earningsX, curY, tableW, tableH, 6).strokeColor(C.border).stroke();
    doc.roundedRect(earningsX, curY, tableW, 24, 6).fill(C.softBg);
    doc.font("Helvetica-Bold").fontSize(8.5).fillColor(C.primary);
    text("EARNINGS & ALLOWANCES", earningsX + 10, curY + 7);
    text("AMOUNT", earningsX, curY + 7, { width: tableW - 10, align: "right" });

    // Right Box: Deductions
    doc.roundedRect(deductionsX, curY, tableW, tableH, 6).strokeColor(C.border).stroke();
    doc.roundedRect(deductionsX, curY, tableW, 24, 6).fill(C.softBg);
    doc.font("Helvetica-Bold").fontSize(8.5).fillColor(C.danger);
    text("DEDUCTIONS & RECOVERIES", deductionsX + 10, curY + 7);
    text("AMOUNT", deductionsX, curY + 7, { width: tableW - 10, align: "right" });

    // Render Rows
    let rowY = curY + 28;
    for (let i = 0; i < maxRows; i++) {
      const earn = earningsList[i];
      const ded = deductionsList[i];

      // Alternating row background
      if (i % 2 === 1) {
        doc.rect(earningsX + 1, rowY - 2, tableW - 2, rowH).fill("#fcfcfd");
        doc.rect(deductionsX + 1, rowY - 2, tableW - 2, rowH).fill("#fcfcfd");
      }

      if (earn) {
        doc.font("Helvetica").fontSize(8).fillColor(C.ink);
        text(earn.label, earningsX + 10, rowY, { width: tableW - 90, ellipsis: true });
        doc.font("Helvetica-Bold").fontSize(8).fillColor(C.ink);
        text(formatInr(earn.amount), earningsX, rowY, { width: tableW - 10, align: "right" });
      }

      if (ded) {
        doc.font("Helvetica").fontSize(8).fillColor(C.ink);
        text(ded.label, deductionsX + 10, rowY, { width: tableW - 90, ellipsis: true });
        doc.font("Helvetica-Bold").fontSize(8).fillColor(C.danger);
        text(formatInr(ded.amount), deductionsX, rowY, { width: tableW - 10, align: "right" });
      }

      rowY += rowH;
    }

    // Subtotal Footers
    const subtotalY = curY + tableH - 24;
    doc.rect(earningsX, subtotalY, tableW, 24).fill(C.softBg);
    doc.rect(deductionsX, subtotalY, tableW, 24).fill(C.softBg);
    doc.moveTo(earningsX, subtotalY).lineTo(earningsX + tableW, subtotalY).strokeColor(C.border).stroke();
    doc.moveTo(deductionsX, subtotalY).lineTo(deductionsX + tableW, subtotalY).strokeColor(C.border).stroke();

    const gross = details.totals?.grossSalary ?? 0;
    const totDeductions = details.totals?.totalDeductions ?? 0;

    doc.font("Helvetica-Bold").fontSize(8.5).fillColor(C.ink);
    text("GROSS EARNINGS", earningsX + 10, subtotalY + 7);
    doc.font("Helvetica-Bold").fontSize(9).fillColor(C.primary);
    text(formatInr(gross), earningsX, subtotalY + 7, { width: tableW - 10, align: "right" });

    doc.font("Helvetica-Bold").fontSize(8.5).fillColor(C.ink);
    text("TOTAL DEDUCTIONS", deductionsX + 10, subtotalY + 7);
    doc.font("Helvetica-Bold").fontSize(9).fillColor(C.danger);
    text(formatInr(totDeductions), deductionsX, subtotalY + 7, { width: tableW - 10, align: "right" });

    curY += tableH + 12;

    // ── 6. Net Take-Home Pay Banner ──────────────────────────────────
    const netH = 50;
    doc.roundedRect(L, curY, W, netH, 8).fill(C.primary);

    doc.font("Helvetica-Bold").fontSize(8).fillColor("#c7d2fe");
    // Short label: the long wording ran into the amount-in-words column, and
    // "DISBURSED" was wrong for payslips that are still pending approval.
    text("NET TAKE-HOME PAY", L + 16, curY + 10, { characterSpacing: 0.8 });

    const netSalary = details.totals?.netSalary ?? 0;
    doc.font("Helvetica-Bold").fontSize(18).fillColor("#ffffff");
    text(formatInr(netSalary), L + 16, curY + 22);

    // Net pay words & formula breakdown
    const words = details.totals?.netSalaryInWords || "";
    if (showWords) {
      doc.font("Helvetica-Oblique").fontSize(7.5).fillColor("#e0e7ff");
      text(words, L + 190, curY + 12, { width: W - 206, ellipsis: true });
    }

    doc.font("Helvetica").fontSize(7.5).fillColor("#c7d2fe");
    const reimbursements = Number(details.totals?.reimbursements || 0);
    const formulaStr = reimbursements > 0
      ? `Math: Gross (${formatInr(gross)}) - Deductions (${formatInr(totDeductions)}) + Reimbursements (${formatInr(reimbursements)}) = ${formatInr(netSalary)}`
      : `Math: Gross (${formatInr(gross)}) - Total Deductions (${formatInr(totDeductions)}) = ${formatInr(netSalary)}`;
    text(formulaStr, L + 190, curY + 30, { width: W - 206, ellipsis: true });

    curY += netH + 14;

    // ── 7. Detailed Deduction Explanation Box (Employee-friendly clarity) ────────
    const explH = 70;
    doc.roundedRect(L, curY, W, explH, 6).fillAndStroke(C.softBg, C.border);

    doc.font("Helvetica-Bold").fontSize(7.5).fillColor(C.ink);
    text("SALARY CALCULATION & DEDUCTIONS EXPLANATION:", L + 10, curY + 7);

    const dailyRate = details.rates?.dailyRate || (details.attendance?.workingDays > 0 ? Math.round((details.totals?.configuredBaseSalary ?? details.totals?.baseSalary) / details.attendance.workingDays) : 0);
    const hourlyRate = details.rates?.hourlyRate || Math.round(dailyRate / 8);

    doc.font("Helvetica").fontSize(7).fillColor(C.body);
    const explLine1 = `• Base Daily Rate: ${formatInr(dailyRate)}/day (Monthly Basic / payroll days) | Hourly Rate: ${formatInr(hourlyRate)}/hr (Daily Rate / 8 hrs).`;
    text(explLine1, L + 10, curY + 19, { width: W - 20, ellipsis: true });

    const lopDays = details.attendance?.unpaidLeaveDays || 0;
    const lopDed = details.attendance?.lopDeduction ?? details.attendance?.unpaidLeaveDeduction ?? 0;
    const shortfallDed = details.attendance?.hoursShortfallDeduction || 0;
    const permDed = details.attendance?.permissionDeduction || 0;
    const lateDed = details.attendance?.lateDeduction || 0;
    const halfDayRows = Array.isArray(details.dailyPayroll) ? details.dailyPayroll.filter((row) => row.status === "HALF_DAY") : [];
    const halfDayMode = details.attendance?.halfDaySalaryMode || halfDayRows.find((row) => row.halfDaySalaryMode)?.halfDaySalaryMode || "HALF_DAY_RATE";
    const halfDayDed = details.attendance?.halfDayDeduction ?? halfDayRows.reduce((sum, row) => sum + Number(row.halfDayDeduction || 0), 0);
    const breakMethod = details.attendance?.breakDeductionMethod === "HALF_DAY_SALARY" ? "half-day salary" : details.attendance?.breakDeductionMethod === "FIXED_PER_MINUTE" ? "fixed per minute" : "hourly rate";
    const lunchMethod = details.attendance?.lunchDeductionMethod === "HALF_DAY_SALARY" ? "half-day salary" : details.attendance?.lunchDeductionMethod === "FIXED_PER_MINUTE" ? "fixed per minute" : "hourly rate";

    const explLine2 = `• Leave Deduction (Loss of Pay): ${lopDays} unpaid days = ${formatInr(lopDed)}. Hour/Permission Deduction: ${formatInr(permDed)}. Late Marks: ${formatInr(lateDed)}.`;
    text(`${explLine2} Short Hours: ${formatInr(shortfallDed)}.`, L + 10, curY + 31, { width: W - 20, ellipsis: true });
    const halfDayRule = halfDayMode === "PRO_RATA_HOURS" ? "actual hours worked" : "50% of the daily rate (hours worked only, if below the half-day minimum)";
    text(`• Half-day rule: ${halfDayRule}; half-day deduction: ${formatInr(halfDayDed)}.`, L + 10, curY + 43, { width: W - 20, ellipsis: true });
    text(`• Break: ${breakMethod} (${formatInr(details.attendance?.breakDeduction || 0)}). Lunch: ${lunchMethod} (${formatInr(details.attendance?.lunchDeduction || 0)}).`, L + 10, curY + 55, { width: W - 20, ellipsis: true });

    curY += explH + 16;

    // ── 8. Signatory & Compliance Footer ─────────────────────────────
    const declaration =
      details.template?.declarationText ||
      "This is an electronically generated and digitally authenticated payslip issued by Clocked HRMS. No physical signature is required.";

    doc.font("Helvetica").fontSize(7).fillColor(C.muted);
    text("COMPLIANCE & AUTHENTICITY NOTICE:", L, curY);
    text(declaration, L, curY + 10, { width: 340, lineBreak: true });

    const sigX = R - 140;
    const sigTitle = details.template?.signatoryTitle || "Head of Human Resources & Finance";
    const sigName = details.template?.signatoryName || "Authorized Signatory";

    if (signatureBuf) {
      try { doc.image(signatureBuf, sigX + 20, curY + 8, { fit: [100, 24], align: "center", valign: "center" }); } catch { /* keep text signature fallback */ }
    }
    doc.moveTo(sigX, curY + 36).lineTo(R, curY + 36).strokeColor(C.muted).stroke();
    doc.font("Helvetica-Bold").fontSize(8).fillColor(C.ink);
    text(sigName, sigX, curY + 40, { width: 140, align: "center", ellipsis: true });
    doc.font("Helvetica").fontSize(7).fillColor(C.muted);
    text(sigTitle, sigX, curY + 51, { width: 140, align: "center", ellipsis: true });
    };

    if (useStatementLayout) {
      drawStatementPage(doc, {
        details,
        logoBuf,
        signatureBuf,
        geometry: { PAGE_W, L, R, W },
        helpers: { text, formatInr, formatDate },
      });
    } else {
      drawStandardPage();
    }

    // ── 9. Attendance & Punch Log (separate page) ────────────────────
    // One row per payroll day so the employee can reconcile every deduction
    // with the punch times it came from.
    const dailyRows = Array.isArray(details.dailyPayroll) ? details.dailyPayroll : [];
    if (showAttendance && dailyRows.length > 0) {
      const IST = "Asia/Kolkata";
      const fmtTime = (value) => {
        if (!value) return "—";
        const d = new Date(value);
        return Number.isNaN(d.getTime())
          ? "—"
          : d.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: true, timeZone: IST }).toUpperCase();
      };
      const fmtDay = (key) => {
        const d = new Date(`${String(key).slice(0, 10)}T00:00:00Z`);
        return Number.isNaN(d.getTime()) ? String(key) : d.toLocaleDateString("en-IN", { day: "2-digit", month: "short", weekday: "short", timeZone: "UTC" });
      };
      const hm = (minutes) => {
        const m = Math.max(0, Math.round(Number(minutes) || 0));
        return m ? `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m` : "—";
      };
      const amt = (v) => (Number(v) > 0 ? Number(v).toLocaleString("en-IN", { maximumFractionDigits: 2 }) : "—");
      const statusStyle = (s) => {
        const k = String(s || "");
        if (k === "PRESENT" || k === "WORK_FROM_HOME" || k === "PAID_LEAVE" || k === "PAID_HALF_DAY_LEAVE") return C.success;
        if (k === "LATE" || k === "SHORT_HOURS") return "#d97706";
        if (k === "ABSENT" || k === "HALF_DAY" || k.includes("UNPAID")) return C.danger;
        return C.muted; // holidays, week-offs, company leave, open day
      };

      const cols = [
        { key: "date", label: "DATE", w: 70, align: "left" },
        { key: "status", label: "STATUS", w: 84, align: "left" },
        { key: "in", label: "PUNCH IN", w: 54, align: "right" },
        { key: "out", label: "PUNCH OUT", w: 54, align: "right" },
        { key: "worked", label: "WORKED", w: 50, align: "right" },
        { key: "pause", label: "BREAKS", w: 50, align: "right" },
        { key: "late", label: "LATE", w: 40, align: "right" },
        { key: "short", label: "SHORT", w: 40, align: "right" },
        { key: "ot", label: "OT", w: 34, align: "right" },
        { key: "ded", label: "DEDUCTION", w: 47, align: "right" },
      ];
      const tableW2 = cols.reduce((s, c) => s + c.w, 0);
      const offsets = [];
      cols.reduce((x, c) => { offsets.push(x); return x + c.w; }, L);

      const drawLogHeader = (first) => {
        doc.addPage();
        doc.rect(0, 0, PAGE_W, 54).fill(C.primary);
        doc.font("Helvetica-Bold").fontSize(13).fillColor("#ffffff");
        text("ATTENDANCE & PUNCH LOG", L, 14, { width: W - 190 });
        doc.font("Helvetica").fontSize(8.5).fillColor("#e0e7ff");
        text(`${details.employee?.name || "Employee"} · ${details.employee?.employeeCode || ""}`, L, 33, { width: W - 190, ellipsis: true });
        text(details.period?.periodLabel || "", R - 180, 16, { width: 180, align: "right" });
        text(`Ref: ${details.referenceNo || ""}${first ? "" : " (cont.)"}`, R - 180, 33, { width: 180, align: "right", ellipsis: true });
        let y = 68;
        doc.rect(L, y, tableW2, 20).fill(C.softBg);
        doc.font("Helvetica-Bold").fontSize(6.5).fillColor(C.muted);
        cols.forEach((c, i) => text(c.label, offsets[i] + 4, y + 7, { width: c.w - 8, align: c.align }));
        return y + 20;
      };

      let y = drawLogHeader(true);
      const rowH = 17;
      const totals = { worked: 0, pause: 0, late: 0, short: 0, ot: 0, ded: 0 };
      dailyRows.forEach((row, idx) => {
        if (y + rowH > PAGE_H - 70) y = drawLogHeader(false);
        const ded = Number(row.lopDeduction || 0) + Number(row.lateDeduction || 0) + Number(row.hoursShortfallDeduction || 0) + Number(row.pauseDeduction || 0);
        const pauseMin = Number(row.breakMinutes || 0) + Number(row.lunchMinutes || 0);
        totals.worked += Number(row.workingMinutes || 0);
        totals.pause += pauseMin;
        totals.late += Number(row.lateMinutes || 0);
        totals.short += Number(row.shortfallMinutes || 0);
        totals.ot += Number(row.overtimeMinutes || 0);
        totals.ded += ded;
        if (idx % 2 === 1) doc.rect(L, y, tableW2, rowH).fill("#fafbfd");
        const label = String(row.status || "").replace(/_/g, " ");
        const cells = {
          date: fmtDay(row.date), status: label, in: fmtTime(row.punchIn), out: fmtTime(row.punchOut),
          worked: hm(row.workingMinutes), pause: hm(pauseMin), late: hm(row.lateMinutes), short: hm(row.shortfallMinutes),
          ot: hm(row.overtimeMinutes), ded: amt(ded),
        };
        cols.forEach((c, i) => {
          const isStatus = c.key === "status";
          doc.font(isStatus || c.key === "ded" ? "Helvetica-Bold" : "Helvetica").fontSize(7)
            .fillColor(isStatus ? statusStyle(row.status) : c.key === "ded" && ded > 0 ? C.danger : C.body);
          text(cells[c.key], offsets[i] + 4, y + 5, { width: c.w - 8, align: c.align, ellipsis: true });
        });
        doc.moveTo(L, y + rowH).lineTo(L + tableW2, y + rowH).lineWidth(0.4).strokeColor(C.border).stroke();
        y += rowH;
      });

      if (y + 26 > PAGE_H - 50) y = drawLogHeader(false);
      doc.rect(L, y + 4, tableW2, 22).fill(C.softBg);
      doc.font("Helvetica-Bold").fontSize(7.5).fillColor(C.ink);
      text("TOTAL", offsets[0] + 4, y + 11, { width: cols[0].w + cols[1].w + cols[2].w + cols[3].w - 8 });
      const tv = { worked: hm(totals.worked), pause: hm(totals.pause), late: hm(totals.late), short: hm(totals.short), ot: hm(totals.ot), ded: amt(totals.ded) };
      cols.forEach((c, i) => { if (tv[c.key] !== undefined) text(tv[c.key], offsets[i] + 4, y + 11, { width: c.w - 8, align: "right", ellipsis: true }); });
      doc.font("Helvetica").fontSize(6.5).fillColor(C.muted);
      text("Times are shown in IST. DEDUCTION = loss of pay + late + short hours + extra break/lunch for that day.", L, y + 34, { width: W });
    }

    doc.end();
  });
}

module.exports = { generatePayslipPdf };
