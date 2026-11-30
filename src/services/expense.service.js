const prisma = require("../config/database");
const notificationDelivery = require("./notification-delivery.service");
const { uploadImage, uploadBuffer: uploadCloudinaryBuffer } = require("../config/cloudinary");
const { uploadBuffer: uploadS3Buffer, getDownloadUrl, deleteObject: deleteS3Object } = require("../config/s3");
const { assertSniffedType } = require("../middleware/upload.middleware");
const { assertCanReview, visibleToReviewer } = require("../utils/approvalChain");
const webhookService = require("./webhook.service");
const { assertStorageAvailable, addStorageObject } = require("./storage-quota.service");

const VALID_CATEGORIES = [
  "TRAVEL",
  "CLIENT_ENTERTAINMENT",
  "FUEL",
  "INTERNET",
  "LEARNING",
  "OTHER",
];

const CATEGORY_MAP = {
  TRAVEL: "TRAVEL",
  CAB: "TRAVEL",
  TAXI: "TRAVEL",
  FLIGHT: "TRAVEL",
  HOTEL: "TRAVEL",
  ACCOMMODATION: "TRAVEL",
  LODGING: "TRAVEL",
  FOOD: "CLIENT_ENTERTAINMENT",
  MEALS: "CLIENT_ENTERTAINMENT",
  DINING: "CLIENT_ENTERTAINMENT",
  ENTERTAINMENT: "CLIENT_ENTERTAINMENT",
  CLIENT_ENTERTAINMENT: "CLIENT_ENTERTAINMENT",
  FUEL: "FUEL",
  GAS: "FUEL",
  PETROL: "FUEL",
  DIESEL: "FUEL",
  MILEAGE: "FUEL",
  INTERNET: "INTERNET",
  WIFI: "INTERNET",
  PHONE: "INTERNET",
  MOBILE: "INTERNET",
  UTILITIES: "INTERNET",
  BILL: "INTERNET",
  LEARNING: "LEARNING",
  TRAINING: "LEARNING",
  COURSE: "LEARNING",
  BOOK: "LEARNING",
  EDUCATION: "LEARNING",
  SUPPLIES: "OTHER",
  OFFICE: "OTHER",
  EQUIPMENT: "OTHER",
  HARDWARE: "OTHER",
  SOFTWARE: "OTHER",
  MISCELLANEOUS: "OTHER",
  MISC: "OTHER",
  OTHER: "OTHER",
};

const normalizeCategory = (cat) => {
  if (!cat) return "OTHER";
  const clean = String(cat).trim().toUpperCase();
  return CATEGORY_MAP[clean] || (VALID_CATEGORIES.includes(clean) ? clean : "OTHER");
};

class ExpenseService {
  async presentClaim(claim) {
    if (!claim?.receiptStorageKey) return claim;
    return {
      ...claim,
      receiptUrl: claim.id ? `/api/expenses/${encodeURIComponent(String(claim.id))}/receipt` : null,
    };
  }

  async getReceiptContent(organizationId, claimId, actor) {
    const claim = await prisma.expenseClaim.findFirst({
      where: { id: claimId, organizationId },
      select: { id: true, employeeId: true, receiptStorageProvider: true, receiptStorageKey: true, receiptUrl: true },
    });
    if (!claim || (!claim.receiptStorageKey && !claim.receiptUrl)) {
      const error = new Error("Receipt not found.");
      error.statusCode = 404;
      throw error;
    }
    const staff = ["SUPER_ADMIN", "COMPANY_ADMIN", "FINANCE_PAYROLL_ADMIN", "DEPARTMENT_MANAGER", "MANAGER", "HR"].includes(actor?.role);
    if (!staff && actor?.employee?.id !== claim.employeeId) {
      const error = new Error("Receipt access denied.");
      error.statusCode = 403;
      throw error;
    }
    if (claim.receiptStorageProvider === "s3") {
      const { getFileContent } = require("../config/s3");
      const file = await getFileContent(claim.receiptStorageKey, organizationId);
      return { ...file, fileName: `receipt-${claim.id}` };
    }
    const response = await fetch(claim.receiptUrl);
    if (!response.ok) {
      const error = new Error("Receipt could not be loaded.");
      error.statusCode = 404;
      throw error;
    }
    return {
      buffer: Buffer.from(await response.arrayBuffer()),
      contentType: response.headers.get("content-type") || "application/octet-stream",
      fileName: `receipt-${claim.id}`,
    };
  }

  async presentClaims(claims) { return Promise.all(claims.map((claim) => this.presentClaim(claim))); }

  /**
   * 1. Submit a new Expense Reimbursement Claim
   */
  async createExpenseClaim(organizationId, employeeId, data) {
    const { category, amount, date, title, description, receiptUrl, receiptData, receiptFile } = data;

    if (!category || amount === undefined || amount === null || String(amount).trim() === "") {
      const error = new Error("Category and amount are required fields.");
      error.statusCode = 400;
      throw error;
    }

    const cleanCategory = normalizeCategory(category);

    const numAmount = Number(amount);
    if (isNaN(numAmount) || numAmount <= 0) {
      const error = new Error("Amount must be a positive number.");
      error.statusCode = 400;
      throw error;
    }

    // Verify employee belongs to this organization
    const employee = await prisma.employee.findFirst({
      where: { id: employeeId, organizationId },
    });
    if (!employee) {
      const error = new Error("Employee not found in this organization.");
      error.statusCode = 404;
      throw error;
    }

    const useS3 = String(process.env.STORAGE_PROVIDER || "").toLowerCase() === "s3";
    const allowLocalStorageFallback = process.env.NODE_ENV !== "production";
    let finalReceiptUrl = receiptUrl || null;
    let receiptPublicId = null;
    let receiptStorageKey = null;
    let receiptStorageProvider = useS3 ? "s3" : "cloudinary";
    let uploadedS3Key = null;

    const maxReceiptBytes = require("../config/upload-policy").UPLOAD_POLICY.receipt.maxBytes;
    const allowedReceiptTypes = ["application/pdf", "image/jpeg", "image/png", "image/webp"];
    const uploadReceiptToS3 = async (buffer, contentType) => {
      if (buffer.length > maxReceiptBytes) throw Object.assign(new Error("Receipt must be 10 MB or smaller."), { statusCode: 400 });
      if (!allowedReceiptTypes.includes(String(contentType).toLowerCase())) throw Object.assign(new Error("Receipt must be a PDF, JPEG, PNG or WebP file."), { statusCode: 400 });
      const result = await uploadS3Buffer(buffer, { organizationId, folder: "receipts", contentType });
      uploadedS3Key = result.key;
      receiptStorageKey = result.key;
      finalReceiptUrl = null;
    };
    const isMissingS3Credentials = (error) =>
      error?.code === "S3_CREDENTIALS_MISSING" ||
      error?.code === "CredentialsProviderError" ||
      error?.name === "CredentialsProviderError";
    const uploadReceiptToCloudinary = async (buffer) => {
      const uploadRes = await uploadCloudinaryBuffer(buffer, { folder: `workpulse/${organizationId}/receipts`, resource_type: "auto" });
      receiptStorageProvider = "cloudinary";
      finalReceiptUrl = uploadRes.secure_url || uploadRes.url;
      receiptPublicId = uploadRes.public_id;
      receiptStorageKey = receiptPublicId;
    };

    if (receiptFile?.buffer) {
      await assertStorageAvailable(organizationId, receiptFile.size || receiptFile.buffer.length);
      assertSniffedType(receiptFile);
      if (useS3) {
        try { await uploadReceiptToS3(receiptFile.buffer, receiptFile.mimetype); }
        catch (error) {
          if (!isMissingS3Credentials(error)) throw error;
          if (!allowLocalStorageFallback) throw error;
          await uploadReceiptToCloudinary(receiptFile.buffer);
        }
      } else await uploadReceiptToCloudinary(receiptFile.buffer);
    }

    const sourceData = receiptData || receiptUrl;
    if (useS3 && !receiptFile?.buffer && typeof sourceData === "string" && sourceData && !sourceData.startsWith("data:") && !/(^|\.)cloudinary\.com\//i.test(sourceData)) {
      const error = new Error("Receipt URLs must use HTTPS Cloudinary storage or be uploaded directly.");
      error.statusCode = 400;
      throw error;
    }
    if (!receiptFile?.buffer && typeof sourceData === "string" && sourceData.startsWith("data:")) {
      try {
        const match = sourceData.match(/^data:([^;,]+);base64,(.+)$/i);
        if (!match) throw new Error("Invalid receipt data");
        const buffer = Buffer.from(match[2], "base64");
        if (useS3) {
          try { await uploadReceiptToS3(buffer, match[1]); }
          catch (error) {
            if (!isMissingS3Credentials(error)) throw error;
            if (!allowLocalStorageFallback) throw error;
            await uploadReceiptToCloudinary(buffer);
          }
        }
        else {
          const uploadRes = await uploadImage(sourceData, { folder: `workpulse/expenses/${organizationId}`, resource_type: "auto" });
          finalReceiptUrl = uploadRes.secure_url || uploadRes.url;
          receiptPublicId = uploadRes.public_id;
          receiptStorageKey = receiptPublicId;
        }
      } catch (cloudErr) {
        const error = new Error("Receipt upload failed. Please retry.");
        error.statusCode = 503;
        throw error;
      }
    }

    const claimDate = date ? new Date(date) : new Date();
    const finalTitle = (title || description || `${cleanCategory.replace(/_/g, " ")} Claim`).slice(0, 150).trim();

    let claim;
    try {
      claim = await prisma.expenseClaim.create({
      data: {
        organizationId,
        employeeId,
        category: cleanCategory,
        amount: numAmount,
        date: claimDate,
        title: finalTitle,
        description: description ? description.trim() : null,
        receiptUrl: finalReceiptUrl,
        receiptPublicId,
        receiptStorageProvider,
        receiptStorageKey,
        status: "PENDING",
      },
      include: {
        employee: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            employeeCode: true,
            department: true,
          },
        },
      },
      });
    } catch (error) {
      if (uploadedS3Key) await deleteS3Object(uploadedS3Key, organizationId).catch(() => {});
      throw error;
    }

    if (receiptStorageKey && (receiptFile?.size || receiptFile?.buffer?.length)) {
      await addStorageObject({ organizationId, provider: receiptStorageProvider, storageKey: receiptStorageKey, bytes: receiptFile.size || receiptFile.buffer.length, mimeType: receiptFile.mimetype, purpose: "receipts" });
    }

    void require("./notification.service").notifyReviewersOfRequest({
      organizationId,
      employeeId,
      title: "New expense claim",
      summary: `submitted an expense claim of ${numAmount}: ${finalTitle}.`,
    });

    return this.presentClaim(claim);
  }

  /**
   * 2. Get Organization-Wide Expense Claims (HR / Manager View)
   */
  async getOrganizationExpenses(organizationId, filters = {}, reviewerRole) {
    const { status, category, employeeId, startDate, endDate, search } = filters;

    const where = { organizationId, ...visibleToReviewer(reviewerRole) };

    if (status) {
      where.status = status;
    }

    if (category) {
      where.category = category;
    }

    if (employeeId) {
      where.employeeId = employeeId;
    }

    if (startDate || endDate) {
      where.date = {};
      if (startDate) where.date.gte = new Date(startDate);
      if (endDate) where.date.lte = new Date(endDate);
    }

    if (search) {
      where.OR = [
        { title: { contains: search, mode: "insensitive" } },
        { description: { contains: search, mode: "insensitive" } },
        {
          employee: {
            OR: [
              { firstName: { contains: search, mode: "insensitive" } },
              { lastName: { contains: search, mode: "insensitive" } },
              { employeeCode: { contains: search, mode: "insensitive" } },
            ],
          },
        },
      ];
    }

    const claims = await prisma.expenseClaim.findMany({
      take: 500, // safety cap: a person's own history can grow for years
      where,
      include: {
        employee: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            employeeCode: true,
            department: true,
          },
        },
        payslip: {
          select: {
            id: true,
            month: true,
            year: true,
            status: true,
          },
        },
      },
      orderBy: { date: "desc" },
    });
    return this.presentClaims(claims);
  }

  /**
   * 3. Get Employee's Own Claims (Self-Service View)
   */
  async getEmployeeExpenses(organizationId, employeeId, filters = {}) {
    const { status, category } = filters;
    const where = { organizationId, employeeId };

    if (status) where.status = status;
    if (category) where.category = category;

    const claims = await prisma.expenseClaim.findMany({
      take: 500, // safety cap: a person's own history can grow for years
      where,
      include: {
        payslip: {
          select: {
            id: true,
            month: true,
            year: true,
            status: true,
          },
        },
      },
      orderBy: { date: "desc" },
    });
    return this.presentClaims(claims);
  }

  /**
   * 4. Review Claim (HR/Manager: Approve or Reject)
   */
  async reviewExpenseClaim(organizationId, claimId, reviewerUserId, reviewData) {
    const { status, reviewNote } = reviewData;

    if (!["APPROVED", "REJECTED"].includes(status)) {
      const error = new Error("Status must be either APPROVED or REJECTED.");
      error.statusCode = 400;
      throw error;
    }

    const claim = await prisma.expenseClaim.findFirst({
      where: { id: claimId, organizationId },
      include: {
        employee: {
          include: {
            user: true,
          },
        },
      },
    });

    if (!claim) {
      const error = new Error("Expense claim not found.");
      error.statusCode = 404;
      throw error;
    }

    if (claim.status === "PAID") {
      const error = new Error("Cannot modify an expense claim that has already been paid/bundled into payroll.");
      error.statusCode = 400;
      throw error;
    }

    if (claim.employee?.userId && claim.employee.userId === reviewerUserId && !["SUPER_ADMIN", "COMPANY_ADMIN"].includes(reviewData?.reviewerRole)) {
      const error = new Error("You cannot review your own expense claim");
      error.statusCode = 403;
      throw error;
    }
    assertCanReview(claim.employee?.user?.role, reviewData?.reviewerRole);

    const updatedClaim = await prisma.expenseClaim.update({
      where: { id: claimId },
      data: {
        status,
        reviewedBy: reviewerUserId,
        reviewNote: reviewNote ? reviewNote.trim() : null,
        reviewedAt: new Date(),
      },
      include: {
        employee: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            employeeCode: true,
          },
        },
      },
    });

    // Create Notification for the employee
    if (claim.employee?.userId) {
      try {
        await notificationDelivery.create({
          data: {
            organizationId,
            userId: claim.employee.userId,
            title: `Expense Claim ${status}: ${claim.title}`,
            message: `Your claim of ₹${Number(claim.amount).toLocaleString("en-IN")} has been ${status.toLowerCase()} by HR/Manager.${reviewNote ? ` Note: "${reviewNote}"` : ""}`,
            type: "EXPENSE",
          },
        });
      } catch (notifyErr) {
        console.warn("Failed to create expense review notification:", notifyErr.message);
      }
    }

    webhookService.dispatch(organizationId, "expense.updated", {
      expenseClaimId: claimId,
      employeeId: claim.employeeId,
      status,
      amount: Number(claim.amount),
      category: claim.category,
    }).catch((err) => console.warn("Failed to dispatch expense webhook:", err.message));

    return updatedClaim;
  }
async deleteExpenseClaim(organizationId, employeeId, claimId, isAdmin = false) {
    const where = { id: claimId, organizationId };
    if (!isAdmin && employeeId) {
      where.employeeId = employeeId;
    }
    const claim = await prisma.expenseClaim.findFirst({
      where,
    });

    if (!claim) {
      const error = new Error("Expense claim not found.");
      error.statusCode = 404;
      throw error;
    }

    const canDeleteApproved = isAdmin && claim.status === "APPROVED" && !claim.payslipId;
    if (claim.status !== "PENDING" && !canDeleteApproved) {
      const error = new Error(
        claim.status === "PAID" || claim.payslipId
          ? "This expense claim is already bundled into payroll and cannot be deleted."
          : "Only pending claims or unbundled approved claims can be deleted.",
      );
      error.statusCode = 400;
      throw error;
    }

    await prisma.expenseClaim.delete({
      where: { id: claimId },
    });

    return { success: true, message: "Claim cancelled successfully" };
  }

  /**
   * 6. Summary KPIs for Dashboard
   */
  async getExpenseSummary(organizationId, filters = {}) {
    const claims = await prisma.expenseClaim.findMany({
      where: { organizationId },
      select: {
        id: true,
        category: true,
        amount: true,
        status: true,
        date: true,
      },
    });

    let totalAmount = 0;
    let pendingAmount = 0;
    let pendingCount = 0;
    let approvedAmount = 0;
    let approvedCount = 0;
    let paidAmount = 0;
    let paidCount = 0;
    let rejectedCount = 0;

    const categoryBreakdown = {};
    for (const cat of VALID_CATEGORIES) {
      categoryBreakdown[cat] = { count: 0, amount: 0 };
    }

    for (const c of claims) {
      const amt = Number(c.amount) || 0;
      totalAmount += amt;

      if (categoryBreakdown[c.category]) {
        categoryBreakdown[c.category].count += 1;
        categoryBreakdown[c.category].amount += amt;
      }

      if (c.status === "PENDING") {
        pendingCount++;
        pendingAmount += amt;
      } else if (c.status === "APPROVED") {
        approvedCount++;
        approvedAmount += amt;
      } else if (c.status === "PAID") {
        paidCount++;
        paidAmount += amt;
      } else if (c.status === "REJECTED") {
        rejectedCount++;
      }
    }

    return {
      totalClaimsCount: claims.length,
      totalAmount,
      pendingCount,
      pendingAmount,
      approvedCount,
      approvedAmount,
      paidCount,
      paidAmount,
      rejectedCount,
      categoryBreakdown,
    };
  }

  /**
   * 7. Get approved claims not yet bundled into any payslip for an employee
   */
  async getApprovedUnbundledReimbursements(organizationId, employeeId) {
    return await prisma.expenseClaim.findMany({
      where: {
        organizationId,
        employeeId,
        status: "APPROVED",
        payslipId: null,
      },
      orderBy: { date: "asc" },
    });
  }
}

module.exports = new ExpenseService();
