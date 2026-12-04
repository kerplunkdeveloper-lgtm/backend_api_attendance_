const payrollService = require("../services/payroll.service");
const prisma = require("../config/database");
const { fail } = require("../utils/response");
const { assertCanSetStatus, assertNotOwnSalary } = require("../utils/payrollAccess");
const notificationDelivery = require("../services/notification-delivery.service");
const logger = require("../utils/logger");

/** Throws 403 when HR (a non-admin) is about to change their own pay. */
const guardOwnSalary = (req, employeeIds) =>
  assertNotOwnSalary({
    role: req.user.role,
    employeeIds,
    findOwn: (ids) =>
      prisma.employee.findFirst({
        where: { organizationId: req.user.organizationId, userId: req.user.id, id: { in: ids } },
        select: { id: true },
      }),
  });

async function resolvePeriod(req) {
  let { month, year, batchId } = req.body || {};
  if (batchId && (!month || !year)) {
    const slip = await prisma.payslip.findFirst({
      where: { id: batchId, organizationId: req.user.organizationId },
      select: { month: true, year: true },
    });
    if (slip) {
      month = slip.month;
      year = slip.year;
    }
  }
  return { month, year, remarks: req.body?.remarks };
}

class PayrollController {
  async upsertSalaryStructure(req, res) {
    try {
      await guardOwnSalary(req, [req.body?.employeeId]);
      const result = await payrollService.upsertSalaryStructure(
        req.user.organizationId,
        req.body,
      );
      return res
        .status(200)
        .json({
          success: true,
          message: "Salary structure updated",
          data: result,
        });
    } catch (err) { return fail(res, err); }
  }

  async getPayrollCycle(req, res) {
    try {
      const now = new Date();
      const month = parseInt(req.query.month, 10) || now.getMonth() + 1;
      const year = parseInt(req.query.year, 10) || now.getFullYear();
      const data = await payrollService.getPayrollCycle(req.user.organizationId, month, year);
      return res.json({ success: true, data });
    } catch (err) { return fail(res, err); }
  }

  async bulkUpsertSalaryStructures(req, res) {
    try {
      await guardOwnSalary(req, (Array.isArray(req.body?.entries) ? req.body.entries : []).map((entry) => entry?.employeeId));
      const result = await payrollService.bulkUpsertSalaryStructures(
        req.user.organizationId,
        req.body,
      );
      return res.status(200).json({
        success: true,
        message: `Salary updated for ${result.updated} employee(s)${result.failed.length ? `, ${result.failed.length} failed` : ""}`,
        data: result,
      });
    } catch (err) { return fail(res, err); }
  }

  async getSalaryStructure(req, res) {
    try {
      const { employeeId } = req.params;
      const result = await payrollService.getSalaryStructure(
        req.user.organizationId,
        employeeId,
      );
      return res.status(200).json({ success: true, data: result });
    } catch (err) { return fail(res, err); }
  }

  async calculate(req, res) {
    try {
      const { employeeId, month, year } = req.query;
      const parsedMonth = Number(month);
      const parsedYear = Number(year);
      if (!Number.isInteger(parsedMonth) || parsedMonth < 1 || parsedMonth > 12 ||
          !Number.isInteger(parsedYear) || parsedYear < 2000 || parsedYear > 2200) {
        return res
          .status(400)
          .json({ success: false, message: "A valid month (1-12) and year are required" });
      }
      const result = employeeId
        ? await payrollService.calculateEmployeePayroll(
            req.user.organizationId,
            employeeId,
            parsedMonth,
            parsedYear,
          )
        : await payrollService.calculateOrganizationPayroll(
            req.user.organizationId,
            parsedMonth,
            parsedYear,
          );
      return res.status(200).json({ success: true, data: result });
    } catch (err) { return fail(res, err); }
  }

  async generate(req, res) {
    const startedAt = Date.now();
    try {
      const { month, year } = req.body;
      if (!month || !year) {
        return res
          .status(400)
          .json({ success: false, message: "month and year are required" });
      }
      const result = await payrollService.generateOrganizationPayslips(
        req.user.organizationId,
        month,
        year,
      );
      logger.info("payroll.generate_completed", {
        requestId: req.requestId,
        organizationId: req.user.organizationId,
        month: Number(month),
        year: Number(year),
        elapsedMs: Date.now() - startedAt,
        totalGenerated: result.totalGenerated,
        totalSkipped: result.totalSkipped,
      });
      return res
        .status(201)
        .json({
          success: true,
          message: "Payslips generated successfully",
          data: result,
        });
    } catch (err) {
      logger.error("payroll.generate_failed", {
        requestId: req.requestId,
        organizationId: req.user?.organizationId,
        month: req.body?.month,
        year: req.body?.year,
        elapsedMs: Date.now() - startedAt,
        error: err,
      });
      return fail(res, err);
    }
  }

  async generateAsync(req, res) {
    try {
      const month = Number(req.body?.month);
      const year = Number(req.body?.year);
      if (!Number.isInteger(month) || month < 1 || month > 12 || !Number.isInteger(year) || year < 2000 || year > 2200) {
        return res.status(400).json({ success: false, message: "A valid month and year are required" });
      }
      const jobs = require("../services/async-job.service");
      const job = await jobs.createJob({ organizationId: req.user.organizationId, userId: req.user.id, type: "PAYROLL_GENERATE", payload: { month, year } });
      return res.status(202).json({ success: true, message: "Payroll generation queued", data: job });
    } catch (err) { return fail(res, err); }
  }

  async getPayslips(req, res) {
    try {
      const result = await payrollService.getPayslips(
        req.user.organizationId,
        req.query,
      );
      return res.status(200).json({ success: true, data: result });
    } catch (err) { return fail(res, err); }
  }

  async getPayrollExportPdf(req, res) {
    try {
      const { pdfBuffer, count } = await payrollService.getPayrollExportPdf(req.user.organizationId, req.query);
      const month = String(req.query.month || "payroll").replace(/[^a-zA-Z0-9_-]/g, "");
      const year = String(req.query.year || "").replace(/[^a-zA-Z0-9_-]/g, "");
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="payroll-${month}-${year || "report"}.pdf"`);
      res.setHeader("Content-Length", pdfBuffer.length);
      res.setHeader("X-Payroll-Export-Count", String(count));
      return res.status(200).send(pdfBuffer);
    } catch (err) { return fail(res, err); }
  }

  async getMyPayslips(req, res) {
    try {
      const result = await payrollService.getMyPayslips(
        req.user.id,
        req.user.organizationId,
      );
      return res.status(200).json({ success: true, data: result });
    } catch (err) { return fail(res, err); }
  }

  async requestPayslip(req, res) {
    try {
      const month = Number(req.body?.month);
      const year = Number(req.body?.year);
      const reason = String(req.body?.reason || "Payslip required").trim();
      const employee = req.user.employee;
      if (!employee?.id) {
        return res.status(400).json({ success: false, message: "Only employee accounts can request payslips." });
      }
      if (!Number.isInteger(month) || month < 1 || month > 12 || !Number.isInteger(year) || year < 2000 || year > 2200) {
        return res.status(400).json({ success: false, message: "A valid payslip month and year are required." });
      }
      const admins = await prisma.user.findMany({
        where: {
          organizationId: req.user.organizationId,
          isActive: true,
          role: { in: ["SUPER_ADMIN", "COMPANY_ADMIN", "FINANCE_PAYROLL_ADMIN", "MANAGER", "HR"] },
        },
        select: { id: true },
      });
      if (!admins.length) {
        return res.status(503).json({ success: false, message: "No HR or payroll administrator is available." });
      }
      const employeeName = `${employee.firstName || "Employee"} ${employee.lastName || ""}`.trim();
      await notificationDelivery.createMany({
        data: admins.map((admin) => ({
          organizationId: req.user.organizationId,
          userId: admin.id,
          title: `Payslip request: ${month}/${year}`,
          message: `${employeeName} requested a payslip for ${month}/${year}. Reason: ${reason}`,
          type: "PAYROLL",
        })),
      });
      return res.status(201).json({ success: true, message: "Payslip request sent to HR and payroll." });
    } catch (err) { return fail(res, err); }
  }

  async approveBatch(req, res) {
    try {
      const { month, year, remarks } = await resolvePeriod(req);
      if (!month || !year) {
        return res
          .status(400)
          .json({ success: false, message: "month and year are required" });
      }
      const result = await payrollService.approvePayrollBatch(
        req.user.organizationId,
        month,
        year,
        req.user.id,
        remarks,
      );
      return res
        .status(200)
        .json({
          success: true,
          message: `Payroll batch approved for ${month}/${year}`,
          data: result,
        });
    } catch (err) { return fail(res, err); }
  }

  async disburseBatch(req, res) {
    try {
      const { month, year, remarks } = await resolvePeriod(req);
      if (!month || !year) {
        return res
          .status(400)
          .json({ success: false, message: "month and year are required" });
      }
      const result = await payrollService.disbursePayrollBatch(
        req.user.organizationId,
        month,
        year,
        req.user.id,
        remarks,
      );
      return res
        .status(200)
        .json({
          success: true,
          message: `Payroll batch marked as disbursed for ${month}/${year}`,
          data: result,
        });
    } catch (err) { return fail(res, err); }
  }

  async disburseIndividual(req, res) {
    try {
      const result = await payrollService.disburseIndividualPayslip(
        req.user.organizationId,
        req.params.id,
        req.user.id,
        req.body?.remarks,
      );
      return res.status(200).json({
        success: true,
        message: "Payslip distributed to the employee",
        data: result,
      });
    } catch (err) { return fail(res, err); }
  }

  async updateStatus(req, res) {
    try {
      const { id } = req.params;
      const { status, remarks } = req.body;
      if (!status) {
        return res
          .status(400)
          .json({ success: false, message: "status is required" });
      }
      assertCanSetStatus(req.user.role, status);
      const result = await payrollService.updatePayslipStatus(
        req.user.organizationId,
        id,
        status,
        req.user.id,
        remarks,
      );
      return res
        .status(200)
        .json({
          success: true,
          message: "Payslip status updated",
          data: result,
        });
    } catch (err) { return fail(res, err); }
  }

  async updateOvertimeAmount(req, res) {
    try {
      const result = await payrollService.updatePayslipOvertimeAmount(
        req.user.organizationId,
        req.params.id,
        req.user.id,
        req.body?.overtimeHours,
        req.body?.overtimePay,
        req.body?.reason,
      );
      return res.status(200).json({ success: true, message: "Final overtime amount updated", data: result });
    } catch (err) { return fail(res, err); }
  }

  async getPayslipDetails(req, res) {
    try {
      const { id } = req.params;
      // Employees may only open their own payslip; salary is not org-public data.
      const restrictToEmployeeId =
        req.user.role === "EMPLOYEE" ? (req.user.employee?.id ?? null) : null;

      if (req.user.role === "EMPLOYEE" && !restrictToEmployeeId) {
        return res
          .status(403)
          .json({
            success: false,
            message: "No employee profile linked to this account",
          });
      }

      const result = await payrollService.getPayslipDetails(
        req.user.organizationId,
        id,
        restrictToEmployeeId,
      );
      return res.status(200).json({ success: true, data: result });
    } catch (err) { return fail(res, err); }
  }

  async getPayslipPdf(req, res) {
    try {
      const { id } = req.params;
      const restrictToEmployeeId =
        req.user.role === "EMPLOYEE" ? (req.user.employee?.id ?? null) : null;

      if (req.user.role === "EMPLOYEE" && !restrictToEmployeeId) {
        return res
          .status(403)
          .json({
            success: false,
            message: "No employee profile linked to this account",
          });
      }

      const { details, pdfBuffer } = await payrollService.getPayslipPdf(
        req.user.organizationId,
        id,
        restrictToEmployeeId,
      );

      const safeEmpCode = String(details.employee?.employeeCode || "EMP").replace(/[^a-zA-Z0-9_-]/g, "");
      const monthName = details.period?.monthName || `M${details.period?.month || ""}`;
      const filename = `Payslip_${monthName}_${details.period?.year || ""}_${safeEmpCode}.pdf`;

      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.setHeader("Content-Length", pdfBuffer.length);
      return res.status(200).send(pdfBuffer);
    } catch (err) { return fail(res, err); }
  }

  async getReports(req, res) {
    try {
      const { month, year } = req.query;
      if (!month || !year) {
        return res
          .status(400)
          .json({
            success: false,
            message: "month and year query parameters are required",
          });
      }
      const result = await payrollService.getPayrollReports(
        req.user.organizationId,
        month,
        year,
      );
      return res.status(200).json({ success: true, data: result });
    } catch (err) { return fail(res, err); }
  }

  async getSalaryHistory(req, res) {
    try {
      const { employeeId } = req.params;
      const result = await payrollService.getEmployeeSalaryHistory(
        req.user.organizationId,
        employeeId,
      );
      return res.status(200).json({ success: true, data: result });
    } catch (err) { return fail(res, err); }
  }

  async recordSalaryRevision(req, res) {
    try {
      await guardOwnSalary(req, [req.body?.employeeId]);
      const result = await payrollService.recordSalaryRevision(
        req.user.organizationId,
        req.body,
        req.user.id,
      );
      return res
        .status(201)
        .json({
          success: true,
          message: "Salary revision recorded successfully",
          data: result,
        });
    } catch (err) { return fail(res, err); }
  }
}

module.exports = new PayrollController();
