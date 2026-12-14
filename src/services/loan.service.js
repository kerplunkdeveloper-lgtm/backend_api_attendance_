const prisma = require("../config/database");
const { assertCanReview, visibleToReviewer } = require("../utils/approvalChain");
const notificationService = require("./notification.service");
const notificationDelivery = require("./notification-delivery.service");
const { DEFAULT_TIMEZONE, getLocalMidnightInstant, getZonedParts } = require("../utils/datetime");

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

const STATUSES = ["PENDING", "APPROVED", "REJECTED", "CLOSED"];
const TYPES = ["LOAN", "ADVANCE"];
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;

const EMPLOYEE_INCLUDE = {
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
};

function badRequest(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

/** Which loans this caller may see. Every list, summary and report goes through this one scope. */
async function scopeWhere(organizationId, user) {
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
  return where;
}

/** Unpaged list used by the approvals inbox and payroll screens. */
async function list(organizationId, user) {
  return prisma.loanAdvance.findMany({
    where: await scopeWhere(organizationId, user),
    include: EMPLOYEE_INCLUDE,
    orderBy: { createdAt: "desc" },
  });
}

async function organizationTimezone(organizationId) {
  const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { timezone: true } });
  return org?.timezone || DEFAULT_TIMEZONE;
}

function intParam(value, name, min, max) {
  if (value === undefined || value === null || value === "" || String(value).toUpperCase() === "ALL") return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw badRequest(`${name} must be a whole number from ${min} to ${max}`);
  return n;
}

/** Calendar year or month as a [start, end) range of instants, in the organization's own timezone. */
function periodRange(year, month, timeZone) {
  const start = new Date(Date.UTC(year, (month || 1) - 1, 1));
  const end = month ? new Date(Date.UTC(year, month, 1)) : new Date(Date.UTC(year + 1, 0, 1));
  return { gte: getLocalMidnightInstant(start, timeZone), lt: getLocalMidnightInstant(end, timeZone) };
}

/**
 * Turns query filters into Prisma conditions (to be ANDed with the caller's scope).
 * `allowed` limits which filters a given endpoint honours.
 */
function buildFilters(query, timeZone, allowed = ["status", "type", "year", "month", "employeeId", "branchId", "departmentId", "search"]) {
  const and = [];
  const can = (key) => allowed.includes(key);

  const status = String(query.status || "").toUpperCase();
  if (can("status") && status && status !== "ALL") {
    if (!STATUSES.includes(status)) throw badRequest(`status must be one of ${STATUSES.join(", ")}`);
    and.push({ status });
  }

  const type = String(query.type || "").toUpperCase();
  if (can("type") && type && type !== "ALL") {
    if (!TYPES.includes(type)) throw badRequest("type must be LOAN or ADVANCE");
    and.push({ type });
  }

  if (can("year") || can("month")) {
    const month = can("month") ? intParam(query.month, "month", 1, 12) : null;
    let year = can("year") ? intParam(query.year, "year", 2000, 2100) : null;
    if (month && !year) year = getZonedParts(new Date(), timeZone).year;
    if (year) and.push({ createdAt: periodRange(year, month, timeZone) });
  }

  if (can("employeeId") && query.employeeId) and.push({ employeeId: String(query.employeeId) });
  if (can("branchId") && query.branchId) and.push({ employee: { branchId: String(query.branchId) } });
  if (can("departmentId") && query.departmentId) and.push({ employee: { departmentId: String(query.departmentId) } });

  if (can("search")) {
    // "Durai selvi" matches first + last name; each word may also match the employee code.
    const words = String(query.search || "").trim().split(/\s+/).filter(Boolean).slice(0, 5);
    for (const word of words) {
      const contains = { contains: word.slice(0, 60), mode: "insensitive" };
      and.push({ employee: { OR: [{ firstName: contains }, { lastName: contains }, { employeeCode: contains }] } });
    }
  }
  return and;
}

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function emptyTotals() {
  return { requests: 0, pending: 0, rejected: 0, active: 0, closed: 0, taken: 0, repaid: 0, outstanding: 0, nextRecovery: 0 };
}

/** `taken` counts only approved/closed loans: pending and rejected requests never paid out. */
function addToTotals(totals, row) {
  const amount = Number(row.amount || 0);
  const outstanding = Number(row.outstanding || 0);
  totals.requests += 1;
  if (row.status === "PENDING") totals.pending += 1;
  else if (row.status === "REJECTED") totals.rejected += 1;
  else if (row.status === "APPROVED" || row.status === "CLOSED") {
    totals.taken += amount;
    totals.repaid += Math.max(0, amount - outstanding);
    if (row.status === "APPROVED") {
      totals.active += 1;
      totals.outstanding += outstanding;
      totals.nextRecovery += Math.min(Number(row.monthlyRecovery || 0), outstanding);
    } else {
      totals.closed += 1;
    }
  }
}

function finalizeTotals(totals) {
  return { ...totals, taken: round2(totals.taken), repaid: round2(totals.repaid), outstanding: round2(totals.outstanding), nextRecovery: round2(totals.nextRecovery) };
}

function sumRows(rows) {
  const totals = emptyTotals();
  for (const row of rows) addToTotals(totals, row);
  return totals;
}

/** Only the columns the totals need, so a large history stays cheap to summarise. */
function fetchAggregateRows(where, { withEmployee = false } = {}) {
  return prisma.loanAdvance.findMany({
    where,
    select: {
      employeeId: true,
      status: true,
      type: true,
      amount: true,
      outstanding: true,
      monthlyRecovery: true,
      createdAt: true,
      ...(withEmployee
        ? { employee: { select: { id: true, firstName: true, lastName: true, employeeCode: true, department: { select: { id: true, name: true } } } } }
        : {}),
    },
  });
}

/** Payroll recoveries from the repayment ledger, grouped by the payroll month they were deducted in. */
async function recoveredByPeriod(organizationId, loanWhere, { employeeId } = {}) {
  const groups = await prisma.loanRepayment.groupBy({
    by: ["year", "month"],
    where: { organizationId, ...(employeeId ? { employeeId } : {}), loan: { is: loanWhere } },
    _sum: { amount: true },
  });
  return groups.map((g) => ({ year: g.year, month: g.month, amount: Number(g._sum?.amount || 0) }));
}

/** One page of requests, plus totals for everything the filters match (not just this page). */
async function listPaged(organizationId, user, query = {}) {
  const timeZone = await organizationTimezone(organizationId);
  const scope = await scopeWhere(organizationId, user);
  const where = { AND: [scope, ...buildFilters(query, timeZone)] };

  const limit = Math.min(MAX_PAGE_SIZE, Math.max(1, parseInt(query.limit, 10) || DEFAULT_PAGE_SIZE));
  const page = Math.max(1, parseInt(query.page, 10) || 1);

  const [total, records, aggregateRows] = await Promise.all([
    prisma.loanAdvance.count({ where }),
    prisma.loanAdvance.findMany({
      where,
      include: EMPLOYEE_INCLUDE,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * limit,
      take: limit,
    }),
    fetchAggregateRows(where),
  ]);

  return {
    records,
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
    summary: finalizeTotals(sumRows(aggregateRows)),
  };
}

/**
 * Yearly totals for every year with activity, and a month-by-month breakdown of one year.
 * Requests and amounts are by the date requested; "recovered" is by the payroll month it was deducted.
 */
async function overview(organizationId, user, query = {}) {
  const timeZone = await organizationTimezone(organizationId);
  const currentYear = getZonedParts(new Date(), timeZone).year;
  const selectedYear = intParam(query.year, "year", 2000, 2100) || currentYear;

  const scope = await scopeWhere(organizationId, user);
  const where = { AND: [scope, ...buildFilters(query, timeZone, ["type", "employeeId", "search"])] };

  const [rows, recoveries] = await Promise.all([fetchAggregateRows(where), recoveredByPeriod(organizationId, where)]);

  const yearTotals = new Map();
  const monthTotals = new Map();
  const yearEntry = (year) => {
    if (!yearTotals.has(year)) yearTotals.set(year, { ...emptyTotals(), recovered: 0 });
    return yearTotals.get(year);
  };
  for (let month = 1; month <= 12; month += 1) monthTotals.set(month, { ...emptyTotals(), recovered: 0 });

  for (const row of rows) {
    const { year, month } = getZonedParts(row.createdAt, timeZone);
    addToTotals(yearEntry(year), row);
    if (year === selectedYear) addToTotals(monthTotals.get(month), row);
  }
  for (const recovery of recoveries) {
    yearEntry(recovery.year).recovered += recovery.amount;
    if (recovery.year === selectedYear && monthTotals.has(recovery.month)) monthTotals.get(recovery.month).recovered += recovery.amount;
  }
  yearEntry(currentYear);
  yearEntry(selectedYear);

  const withRecovered = (totals) => ({ ...finalizeTotals(totals), recovered: round2(totals.recovered) });
  return {
    selectedYear,
    years: [...yearTotals.entries()].sort((a, b) => b[0] - a[0]).map(([year, totals]) => ({ year, ...withRecovered(totals) })),
    months: [...monthTotals.entries()].map(([month, totals]) => ({ month, ...withRecovered(totals) })),
    totals: withRecovered({ ...sumRows(rows), recovered: recoveries.reduce((sum, r) => sum + r.amount, 0) }),
  };
}

const fullName = (employee) => `${employee?.firstName || ""} ${employee?.lastName || ""}`.trim();

/** One row per employee who has taken a loan or advance, with how much they took, repaid and still owe. */
async function employeeReport(organizationId, user, query = {}) {
  const timeZone = await organizationTimezone(organizationId);
  const scope = await scopeWhere(organizationId, user);
  const where = { AND: [scope, ...buildFilters(query, timeZone, ["type", "status", "year", "month", "search"])] };
  const rows = await fetchAggregateRows(where, { withEmployee: true });

  const byEmployee = new Map();
  for (const row of rows) {
    if (!byEmployee.has(row.employeeId)) {
      byEmployee.set(row.employeeId, { employee: row.employee, totals: emptyTotals(), years: new Set(), lastRequestedAt: null });
    }
    const entry = byEmployee.get(row.employeeId);
    addToTotals(entry.totals, row);
    entry.years.add(getZonedParts(row.createdAt, timeZone).year);
    if (!entry.lastRequestedAt || row.createdAt > entry.lastRequestedAt) entry.lastRequestedAt = row.createdAt;
  }

  const all = [...byEmployee.values()]
    .map((entry) => ({
      employee: {
        id: entry.employee?.id,
        name: fullName(entry.employee),
        employeeCode: entry.employee?.employeeCode || null,
        department: entry.employee?.department?.name || null,
      },
      ...finalizeTotals(entry.totals),
      years: [...entry.years].sort((a, b) => b - a),
      lastRequestedAt: entry.lastRequestedAt,
    }))
    .sort((a, b) => b.outstanding - a.outstanding || b.taken - a.taken || a.employee.name.localeCompare(b.employee.name));

  const limit = Math.min(MAX_PAGE_SIZE, Math.max(1, parseInt(query.limit, 10) || DEFAULT_PAGE_SIZE));
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  return {
    records: all.slice((page - 1) * limit, page * limit),
    total: all.length,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(all.length / limit)),
    summary: finalizeTotals(sumRows(rows)),
  };
}

/** Everything one employee has taken, year by year. */
async function employeeHistory(organizationId, user, employeeId) {
  const timeZone = await organizationTimezone(organizationId);
  const scope = await scopeWhere(organizationId, user);
  const where = { AND: [scope, { employeeId: String(employeeId) }] };
  const [rows, recoveries] = await Promise.all([
    fetchAggregateRows(where, { withEmployee: true }),
    recoveredByPeriod(organizationId, where, { employeeId: String(employeeId) }),
  ]);
  if (!rows.length) {
    const err = new Error("No loans or advances found for this employee");
    err.statusCode = 404;
    throw err;
  }

  const years = new Map();
  const yearEntry = (year) => {
    if (!years.has(year)) years.set(year, { ...emptyTotals(), recovered: 0 });
    return years.get(year);
  };
  for (const row of rows) addToTotals(yearEntry(getZonedParts(row.createdAt, timeZone).year), row);
  for (const recovery of recoveries) yearEntry(recovery.year).recovered += recovery.amount;

  const withRecovered = (totals) => ({ ...finalizeTotals(totals), recovered: round2(totals.recovered) });
  const employee = rows[0].employee;
  return {
    employee: { id: employee?.id, name: fullName(employee), employeeCode: employee?.employeeCode || null, department: employee?.department?.name || null },
    totals: withRecovered({ ...sumRows(rows), recovered: recoveries.reduce((sum, r) => sum + r.amount, 0) }),
    years: [...years.entries()].sort((a, b) => b[0] - a[0]).map(([year, totals]) => ({ year, ...withRecovered(totals) })),
  };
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
    // userId is needed below to tell the employee about the decision.
    include: { employee: { select: { userId: true, user: { select: { role: true } } } } },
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

module.exports = {
  apply,
  list,
  listPaged,
  overview,
  employeeReport,
  employeeHistory,
  review,
  outstandingForEmployee,
  recoverForPayroll,
};
