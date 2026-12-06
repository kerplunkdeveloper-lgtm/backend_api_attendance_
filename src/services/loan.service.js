const prisma = require("../config/database");
const { assertCanReview, visibleToReviewer } = require("../utils/approvalChain");
const notificationService = require("./notification.service");
const notificationDelivery = require("./notification-delivery.service");

function num(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) {
    const err = new Error("Amount must be a finite non-negative number");
    err.statusCode = 400;
    throw err;
  }
  return n;
}

async function apply(organizationId, user, payload) {
  // Only an HR/admin may file for somebody else. Without an employeeId they file for themselves:
  // an undefined id would otherwise match the first employee in the organization.
  const onBehalfOf = user.role !== "EMPLOYEE" && payload.employeeId ? String(payload.employeeId) : null;
  const employee = await prisma.employee.findFirst({
    where: onBehalfOf ? { id: onBehalfOf, organizationId } : { organizationId, userId: user.id },
  });
  if (!employee) {
    const err = new Error("Employee not found");
    err.statusCode = 404;
    throw err;
  }
  const amount = num(payload.amount);
  if (amount <= 0) {
    const err = new Error("Amount must be greater than 0");
    err.statusCode = 400;
    throw err;
  }
  const monthlyRecovery = payload.monthlyRecovery === undefined ? 0 : num(payload.monthlyRecovery);
  if (monthlyRecovery > amount) {
    const err = new Error("Monthly recovery cannot exceed the loan amount");
    err.statusCode = 400;
    throw err;
  }
  const request = await prisma.loanAdvance.create({
    data: {
      organizationId,
      employeeId: employee.id,
      type: payload.type === "LOAN" ? "LOAN" : "ADVANCE",
      amount,
      monthlyRecovery,
      outstanding: amount,
      reason: payload.reason ? String(payload.reason).trim() : null,
      status: "PENDING",
    },
    include: { employee: { select: { firstName: true, lastName: true, employeeCode: true } } },
  });
  await notificationService.notifyReviewersOfRequest({
    organizationId,
    employeeId: employee.id,
    title: "New loan or advance request",
    summary: `requested a ${request.type === "LOAN" ? "loan" : "salary advance"} of ₹${Number(request.amount).toLocaleString("en-IN")}. Open Loans & advances to review it.`,
    type: "APPROVAL",
    reviewerRoles: ["SUPER_ADMIN", "COMPANY_ADMIN", "HR"],
  });
  return request;
}

async function list(organizationId, user) {
  const where = { organizationId };
  if (user.role === "EMPLOYEE") {
    const emp = await prisma.employee.findFirst({ where: { organizationId, userId: user.id } });
    where.employeeId = emp?.id || "__none__";
  } else if (user.role === "HR") {
    where.employee = { user: { is: { role: { in: ["EMPLOYEE", "FINANCE_PAYROLL_ADMIN"] } } } };
  } else if (user.role === "FINANCE_PAYROLL_ADMIN") {
    const ownEmployee = await prisma.employee.findFirst({ where: { organizationId, userId: user.id }, select: { id: true } });
    where.OR = [
      { employee: { user: { is: { role: "EMPLOYEE" } } } },
      ...(ownEmployee ? [{ employeeId: ownEmployee.id }] : []),
    ];
  } else {
    Object.assign(where, visibleToReviewer(user.role));
  }
  return prisma.loanAdvance.findMany({
    where,
    include: {
      employee: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          employeeCode: true,
          branchId: true,
          departmentId: true,
          branch: { select: { id: true, name: true } },
          department: { select: { id: true, name: true } },
        },
      },
    },
    orderBy: { createdAt: "desc" },
  });
}

async function review(organizationId, id, payload, reviewerUserId, reviewerRole = "COMPANY_ADMIN") {
  const status = String(payload.status || "").toUpperCase();
  if (!["APPROVED", "REJECTED", "CLOSED"].includes(status)) {
    const err = new Error("status must be APPROVED, REJECTED or CLOSED");
    err.statusCode = 400;
    throw err;
  }
  const existing = await prisma.loanAdvance.findFirst({
    where: { id, organizationId },
    include: { employee: { select: { user: { select: { role: true } } } } },
  });
  if (!existing) {
    const err = new Error("Loan / advance not found");
    err.statusCode = 404;
    throw err;
  }
  // Same two-level chain as leave, expenses and overtime: HR and admin requests need an admin.
  const hrCanReviewFinanceRequest = reviewerRole === "HR" && existing.employee?.user?.role === "FINANCE_PAYROLL_ADMIN";
  if (status !== "CLOSED" && !hrCanReviewFinanceRequest) assertCanReview(existing.employee?.user?.role, reviewerRole);
  if (status === "CLOSED" && existing.status !== "APPROVED") {
    const err = new Error("Only an approved loan can be closed");
    err.statusCode = 400;
    throw err;
  }
  if (["APPROVED", "REJECTED"].includes(status) && existing.status !== "PENDING") {
    const err = new Error(`Loan has already been ${existing.status.toLowerCase()}`);
    err.statusCode = 400;
    throw err;
  }
  const monthlyRecovery =
    payload.monthlyRecovery !== undefined ? num(payload.monthlyRecovery) : undefined;
  if (monthlyRecovery !== undefined && monthlyRecovery > Number(existing.amount)) {
    const err = new Error("Monthly recovery cannot exceed the loan amount");
    err.statusCode = 400;
    throw err;
  }
  // A loan with no monthly recovery is never deducted from payroll, so it would stay outstanding forever.
  if (status === "APPROVED") {
    const recovery = monthlyRecovery !== undefined ? monthlyRecovery : Number(existing.monthlyRecovery || 0);
    if (!(recovery > 0)) {
      const err = new Error("Set a monthly recovery amount before approving, or the loan is never deducted from payroll.");
      err.statusCode = 400;
      throw err;
    }
  }
  const updated = await prisma.loanAdvance.update({
    where: { id },
    data: {
      status,
      monthlyRecovery,
      reviewNote: payload.reviewNote || null,
      reviewedByUserId: reviewerUserId,
    },
    include: { employee: { select: { firstName: true, lastName: true, employeeCode: true } } },
  });
  if (existing.employee?.userId) {
    await notificationDelivery.create({
      data: {
        organizationId,
        userId: existing.employee.userId,
        title: `Loan or advance ${status.toLowerCase()}`,
        message: `Your ${existing.type === "LOAN" ? "loan" : "salary advance"} request was ${status.toLowerCase()}.${payload.reviewNote ? ` ${payload.reviewNote}` : ""}`,
        type: "LOAN",
      },
    });
  }
  return updated;
}

async function outstandingForEmployee(organizationId, employeeId, client = prisma) {
  const rows = await client.loanAdvance.findMany({
    where: { organizationId, employeeId, status: "APPROVED" },
  });
  return rows.reduce((sum, row) => sum + Number(row.outstanding || 0), 0);
}

/**
 * Preview or apply monthly payroll recovery. When `commit` is true, writes a
 * repayment ledger row and decrements outstanding inside the given transaction.
 */
async function recoverForPayroll({ organizationId, employeeId, month, year, payslipId, commit, tx }) {
  const client = tx || prisma;
  if (!client.loanAdvance?.findMany) return { total: 0, recoveries: [] };

  // The repayment ledger is the source of truth for a payroll period. A loan
  // may be CLOSED after the first run, so looking only at active loans makes a
  // regeneration erase an already recovered amount from the payslip.
  const existingRepayments = client.loanRepayment?.findMany
    ? await client.loanRepayment.findMany({
        where: { organizationId, employeeId, month, year, source: "PAYROLL" },
        include: {
          loan: {
            select: {
              id: true,
              amount: true,
              monthlyRecovery: true,
              outstanding: true,
              status: true,
            },
          },
        },
      })
    : [];
  const postedByLoanId = new Map(existingRepayments.map((repayment) => [repayment.loanId, repayment]));
  const recoveries = [];
  let total = 0;

  for (const repayment of existingRepayments) {
    const amount = Number(repayment.amount || 0);
    if (commit && payslipId && repayment.payslipId !== payslipId && client.loanRepayment?.update) {
      await client.loanRepayment.update({
        where: { id: repayment.id },
        data: { payslipId },
      });
    }
    total += amount;
    recoveries.push({
      repaymentId: repayment.id,
      loanId: repayment.loanId,
      amount,
      approvedAmount: Number(repayment.loan?.amount || 0),
      monthlyRecovery: Number(repayment.loan?.monthlyRecovery || 0),
      outstanding: Number(repayment.loan?.outstanding || 0),
      loanStatus: repayment.loan?.status || "CLOSED",
      alreadyPosted: true,
      payslipId: payslipId || repayment.payslipId || null,
    });
  }

  const loans = await client.loanAdvance.findMany({
    where: {
      organizationId,
      employeeId,
      status: "APPROVED",
      outstanding: { gt: 0 },
    },
  });

  for (const loan of loans) {
    if (postedByLoanId.has(loan.id)) continue;
    const planned = Math.min(Number(loan.monthlyRecovery || 0), Number(loan.outstanding || 0));
    if (planned <= 0) continue;

    let amount = planned;
    if (client.loanRepayment?.findFirst) {
      const existing = await client.loanRepayment.findFirst({
        where: { loanId: loan.id, organizationId, employeeId, year, month, source: "PAYROLL" },
      });
      if (existing) {
        amount = Number(existing.amount);
        if (commit && payslipId && existing.payslipId !== payslipId && client.loanRepayment.update) {
          await client.loanRepayment.update({ where: { id: existing.id }, data: { payslipId } });
        }
        total += amount;
        recoveries.push({
          repaymentId: existing.id,
          loanId: loan.id,
          amount,
          approvedAmount: Number(loan.amount || 0),
          monthlyRecovery: Number(loan.monthlyRecovery || 0),
          outstanding: Number(loan.outstanding || 0),
          loanStatus: loan.status,
          alreadyPosted: true,
          payslipId: payslipId || existing.payslipId || null,
        });
        continue;
      }
    }

    // Serialize recoveries for one loan. The repayment unique key prevents a
    // duplicate ledger row, while this row lock prevents a second concurrent
    // payroll from deducting the same outstanding balance before it discovers
    // the first period row.
    if (commit && client.$queryRaw && client.loanRepayment?.findFirst) {
      await client.$queryRaw`SELECT "id" FROM "LoanAdvance" WHERE "id" = ${loan.id} AND "organizationId" = ${organizationId} FOR UPDATE`;
      const lockedExisting = await client.loanRepayment.findFirst({
        where: { loanId: loan.id, organizationId, employeeId, year, month, source: "PAYROLL" },
      });
      if (lockedExisting) {
        amount = Number(lockedExisting.amount || 0);
        if (payslipId && lockedExisting.payslipId !== payslipId && client.loanRepayment.update) {
          await client.loanRepayment.update({ where: { id: lockedExisting.id }, data: { payslipId } });
        }
        total += amount;
        recoveries.push({ repaymentId: lockedExisting.id, loanId: loan.id, amount, approvedAmount: Number(loan.amount || 0), monthlyRecovery: Number(loan.monthlyRecovery || 0), outstanding: Number(loan.outstanding || 0), loanStatus: loan.status, alreadyPosted: true, payslipId: payslipId || lockedExisting.payslipId || null });
        continue;
      }
    }

    let repayment = null;
    if (commit) {
      if (client.loanRepayment) {
        try {
          repayment = await client.loanRepayment.create({
            data: {
              organizationId,
              loanId: loan.id,
              employeeId,
              amount,
              year,
              month,
              source: "PAYROLL",
              payslipId: payslipId || null,
            },
          });
        } catch (error) {
          // Another concurrent regeneration may have won the unique period
          // key. Reuse its ledger row and do not deduct the loan a second time.
          if (error?.code !== "P2002" || !client.loanRepayment.findFirst) throw error;
          const concurrent = await client.loanRepayment.findFirst({ where: { loanId: loan.id, organizationId, employeeId, year, month, source: "PAYROLL" } });
          if (!concurrent) throw error;
          if (payslipId && concurrent.payslipId !== payslipId && client.loanRepayment.update) {
            await client.loanRepayment.update({ where: { id: concurrent.id }, data: { payslipId } });
          }
          amount = Number(concurrent.amount || 0);
          total += amount;
          recoveries.push({ repaymentId: concurrent.id, loanId: loan.id, amount, approvedAmount: Number(loan.amount || 0), monthlyRecovery: Number(loan.monthlyRecovery || 0), outstanding: Number(loan.outstanding || 0), loanStatus: loan.status, alreadyPosted: true, payslipId: payslipId || concurrent.payslipId || null });
          continue;
        }
      }
      if (client.loanAdvance.updateMany) {
        const updated = await client.loanAdvance.updateMany({
          where: { id: loan.id, organizationId, status: "APPROVED", outstanding: { gte: amount } },
          data: { outstanding: { decrement: amount } },
        });
        if (!updated.count) throw Object.assign(new Error("Loan recovery changed concurrently; regenerate payroll again."), { statusCode: 409 });
        const current = client.loanAdvance.findUnique ? await client.loanAdvance.findUnique({ where: { id: loan.id }, select: { outstanding: true } }) : null;
        if (current && Number(current.outstanding) <= 0) await client.loanAdvance.update({ where: { id: loan.id }, data: { status: "CLOSED" } });
      } else {
        const nextOutstanding = Math.max(0, Number(loan.outstanding) - amount);
        await client.loanAdvance.update({ where: { id: loan.id }, data: { outstanding: nextOutstanding, status: nextOutstanding <= 0 ? "CLOSED" : "APPROVED" } });
      }
    }

    total += amount;
    recoveries.push({ repaymentId: repayment?.id || null, loanId: loan.id, amount, approvedAmount: Number(loan.amount || 0), monthlyRecovery: Number(loan.monthlyRecovery || 0), outstanding: Math.max(0, Number(loan.outstanding || 0) - amount), loanStatus: amount >= Number(loan.outstanding || 0) ? "CLOSED" : "APPROVED", alreadyPosted: false, payslipId: payslipId || null });
  }

  return { total, recoveries };
}

module.exports = { apply, list, review, outstandingForEmployee, recoverForPayroll };
