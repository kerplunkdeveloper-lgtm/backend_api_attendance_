const prisma = require("../config/database");
const notificationService = require("./notification.service");
const auditService = require("./audit.service");
const { uploadBuffer: uploadCloudinaryBuffer } = require("../config/cloudinary");
const { uploadBuffer: uploadS3Buffer, deleteObject: deleteS3Object, getFileContent } = require("../config/s3");
const { assertSniffedType } = require("../middleware/upload.middleware");
const { assertStorageAvailable, addStorageObject } = require("./storage-quota.service");

const REFERENCE_IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"];
const REFERENCE_IMAGE_MAX_BYTES = 5 * 1024 * 1024;

/**
 * Company requests: equipment / software / furniture purchase workflow.
 *
 *   SUBMITTED -> (UNDER_REVIEW) -> APPROVED -> SCHEDULED -> ORDERED -> DELIVERED
 *        \-> REJECTED                 (team lead / manager decides)
 *        \-> CANCELLED                (requester, before approval)
 *
 *  Stage 1 (approve / reject): the requester's team lead, department manager, HR/manager or an admin.
 *  Stage 2 (cost + delivery date, order, deliver, budget): admins and finance only.
 */

const ADMIN_ROLES = ["SUPER_ADMIN", "COMPANY_ADMIN"];
const PROCUREMENT_ROLES = [...ADMIN_ROLES, "FINANCE_PAYROLL_ADMIN"];
const LEAD_ROLES = ["TEAM_LEADER", "DEPARTMENT_MANAGER"];
const WIDE_REVIEW_ROLES = [...PROCUREMENT_ROLES, "MANAGER", "HR"];

const CATEGORIES = [
  { value: "HARDWARE", label: "Hardware" },
  { value: "STORAGE_MEDIA", label: "Storage & media" },
  { value: "MOBILE_DEVICE", label: "Mobile device" },
  { value: "ACCESSORY", label: "Accessory" },
  { value: "SOFTWARE", label: "Software / subscription" },
  { value: "FURNITURE", label: "Furniture" },
  { value: "CAMERA_VIDEO", label: "Camera & video gear" },
  { value: "AUDIO_LIGHTING", label: "Audio & lighting" },
  { value: "NETWORK", label: "Network & internet" },
  { value: "STATIONERY", label: "Printing & stationery" },
  { value: "PANTRY", label: "Pantry & refreshments" },
  { value: "OTHER", label: "Other" },
];
const PRIORITIES = ["LOW", "NORMAL", "URGENT"];
const TYPES = ["NEW", "REPLACEMENT", "REPAIR"];
const OPEN_FOR_APPROVAL = ["SUBMITTED", "UNDER_REVIEW"];
const COMMITTED_STATUSES = ["SCHEDULED", "ORDERED"];
const CATEGORY_VALUES = CATEGORIES.map((item) => item.value);

const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const money = (value) => (value === null || value === undefined ? null : Number(value));
const clean = (value, max) => {
  const text = String(value ?? "").trim();
  return text ? text.slice(0, max) : null;
};

/** Date-only input (YYYY-MM-DD) -> UTC midnight, so the stored day never shifts with timezone. */
function parseDay(value, label) {
  if (value === undefined || value === null || value === "") return null;
  const match = String(value).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) throw fail(`${label} is not a valid date.`);
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (Number.isNaN(date.getTime()) || date.getUTCMonth() !== Number(match[2]) - 1) throw fail(`${label} is not a valid date.`);
  return date;
}
const todayUtc = () => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
};
const monthKey = (date) => `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;

function parseAmount(value, label, { required = false } = {}) {
  if (value === undefined || value === null || value === "") {
    if (required) throw fail(`${label} is required.`);
    return null;
  }
  const amount = Number(String(value).replace(/,/g, ""));
  if (!Number.isFinite(amount) || amount < 0 || amount > 100000000) throw fail(`${label} must be a valid amount.`);
  return Math.round(amount * 100) / 100;
}

async function getEmployeeForUser(organizationId, userId) {
  return prisma.employee.findFirst({
    where: { organizationId, userId, deletedAt: null },
    select: { id: true, firstName: true, lastName: true, departmentId: true, reportingManagerId: true },
  });
}

const personName = (employee) => [employee?.firstName, employee?.lastName].filter(Boolean).join(" ").trim() || "An employee";

const INCLUDE = {
  requester: {
    select: {
      id: true, firstName: true, lastName: true, employeeCode: true, reportingManagerId: true, departmentId: true,
      department: { select: { name: true } },
      user: { select: { role: true } },
    },
  },
};

/** What the signed-in user may do with a request, so the UI never has to guess. */
function capabilitiesFor(request, user, myEmployeeId) {
  const isOwner = request.requester?.id === myEmployeeId;
  const isProcurement = PROCUREMENT_ROLES.includes(user.role);
  const requesterIsStaff = request.requester?.user?.role && request.requester.user.role !== "EMPLOYEE";
  let canDecide = false;
  if (OPEN_FOR_APPROVAL.includes(request.status)) {
    if (ADMIN_ROLES.includes(user.role)) canDecide = true;
    else if (!isOwner && !requesterIsStaff) {
      if (["MANAGER", "HR", "FINANCE_PAYROLL_ADMIN"].includes(user.role)) canDecide = true;
      else if (LEAD_ROLES.includes(user.role)) canDecide = true; // scope already enforced by visibility
    }
  }
  return {
    canDecide,
    canPlan: isProcurement && ["APPROVED", "SCHEDULED", "ORDERED"].includes(request.status),
    canMarkOrdered: isProcurement && request.status === "SCHEDULED",
    canMarkDelivered: isProcurement && ["SCHEDULED", "ORDERED"].includes(request.status),
    canCancel: (isOwner || ADMIN_ROLES.includes(user.role)) && OPEN_FOR_APPROVAL.includes(request.status),
    isOwner,
  };
}

const NEXT_STEP = {
  SUBMITTED: "Waiting for your team lead to approve.",
  UNDER_REVIEW: "Your team lead is reviewing this request.",
  APPROVED: "Approved. Admin will add the cost and delivery date.",
  SCHEDULED: "Cost and delivery date are set. Admin will place the order.",
  ORDERED: "Ordered. It will be delivered by the planned date.",
  DELIVERED: "Delivered. Nothing more to do.",
  REJECTED: "This request was not approved.",
  CANCELLED: "This request was cancelled.",
};

function present(request, user, myEmployeeId) {
  const { requester, referenceImageProvider, referenceImageKey, referenceImageUrl, ...rest } = request;
  const hasImage = Boolean(referenceImageKey || referenceImageUrl);
  return {
    ...rest,
    // Always served through the API so access follows the same visibility rules as the request.
    referenceImageUrl: hasImage ? `/api/company-requests/${encodeURIComponent(request.id)}/reference-image` : null,
    indicativePrice: money(request.indicativePrice),
    finalCost: money(request.finalCost),
    reference: `REQ-${String(request.requestNo).padStart(4, "0")}`,
    requesterName: personName(requester),
    requesterCode: requester?.employeeCode || null,
    team: requester?.department?.name || "No team",
    nextStep: NEXT_STEP[request.status] || "",
    ...capabilitiesFor(request, user, myEmployeeId),
  };
}

/** Which requests this user may see. Employees: own. Leads: own + their team. Others: all. */
async function visibilityWhere(organizationId, user, employee) {
  const where = { organizationId };
  if (WIDE_REVIEW_ROLES.includes(user.role)) return where;
  const ors = [];
  if (employee) ors.push({ requesterId: employee.id });
  if (LEAD_ROLES.includes(user.role) && employee) {
    ors.push({ requester: { reportingManagerId: employee.id } });
    if (employee.departmentId) ors.push({ requester: { departmentId: employee.departmentId } });
  }
  where.OR = ors.length ? ors : [{ requesterId: "__none__" }];
  return where;
}

async function recordEvent(db, { organizationId, requestId, user, action, note }) {
  const actor = await db.employee.findFirst({
    where: { organizationId, userId: user.id },
    select: { firstName: true, lastName: true },
  });
  return db.companyRequestEvent.create({
    data: {
      organizationId, requestId, actorUserId: user.id,
      actorName: actor ? personName(actor) : (user.email || null),
      action, note: note || null,
    },
  });
}

function audit(user, organizationId, request, action, details) {
  void auditService.logAction({
    organizationId, userId: user.id, action, entity: "COMPANY_REQUEST", entityId: request.id,
    eventType: `COMPANY_REQUEST_${action}`, details,
  }).catch(() => {});
}

async function notifyUsers(organizationId, userIds, title, message) {
  const unique = [...new Set(userIds.filter(Boolean))].slice(0, 60);
  await Promise.all(unique.map((userId) =>
    notificationService.createNotification({ organizationId, userId, title, message, type: "SYSTEM" }).catch(() => null)));
}

async function approverUserIds(organizationId, requester, requesterUserId) {
  const ids = [];
  if (requester.reportingManagerId) {
    const manager = await prisma.employee.findFirst({ where: { id: requester.reportingManagerId, organizationId }, select: { userId: true } });
    if (manager?.userId) ids.push(manager.userId);
  }
  const roles = [...ADMIN_ROLES, "MANAGER", "HR"];
  const users = await prisma.user.findMany({
    where: {
      organizationId, isActive: true,
      OR: [
        { role: { in: roles } },
        ...(requester.departmentId && !ids.length ? [{ role: { in: LEAD_ROLES }, employee: { is: { departmentId: requester.departmentId } } }] : []),
      ],
    },
    select: { id: true },
    take: 60,
  });
  users.forEach((item) => ids.push(item.id));
  return ids.filter((id) => id !== requesterUserId);
}

async function procurementUserIds(organizationId) {
  const users = await prisma.user.findMany({
    where: { organizationId, isActive: true, role: { in: PROCUREMENT_ROLES } },
    select: { id: true },
    take: 40,
  });
  return users.map((item) => item.id);
}

/** Stores the optional reference photo (S3 when configured, otherwise Cloudinary). */
async function storeReferenceImage(organizationId, file) {
  if (!REFERENCE_IMAGE_TYPES.includes(file.mimetype)) throw fail("Attach a JPG, PNG or WebP photo.", 415);
  const size = file.size || file.buffer.length;
  if (size > REFERENCE_IMAGE_MAX_BYTES) throw fail("The photo is too large. Choose one under 5 MB.", 413);
  assertSniffedType(file); // real image bytes, not just a claimed type
  await assertStorageAvailable(organizationId, size);

  // A storage failure must reach the user as a clear, retryable message (not a bare 500),
  // and must never stop them from raising the request without a photo.
  const storageFailure = (error) => {
    console.error("[company-requests] reference photo upload failed:", error?.message || error);
    return error?.statusCode && error.statusCode < 500
      ? error
      : fail("The photo could not be uploaded right now. Try again, or submit the request without a photo.", 503);
  };

  const useS3 = String(process.env.STORAGE_PROVIDER || "").toLowerCase() === "s3";
  let stored = null;
  if (useS3) {
    try {
      const result = await uploadS3Buffer(file.buffer, { organizationId, folder: "company-requests", contentType: file.mimetype });
      stored = { provider: "s3", key: result.key, url: null };
    } catch (error) {
      if (error?.code !== "S3_CREDENTIALS_MISSING") throw storageFailure(error);
    }
  }
  if (!stored) {
    try {
      const result = await uploadCloudinaryBuffer(file.buffer, { folder: `workpulse/${organizationId}/company-requests`, resource_type: "image" });
      stored = { provider: "cloudinary", key: result.public_id, url: result.secure_url || result.url };
    } catch (error) {
      throw storageFailure(error);
    }
  }
  await addStorageObject({ organizationId, provider: stored.provider, storageKey: stored.key, bytes: size, mimeType: file.mimetype, purpose: "company-requests" });
  return stored;
}

async function getSettings(organizationId) {
  const row = await prisma.companyRequestSettings.findUnique({ where: { organizationId } });
  return { monthlyBudget: money(row?.monthlyBudget) || 0 };
}

class CompanyRequestService {
  async meta(organizationId, user) {
    const settings = await getSettings(organizationId);
    return {
      categories: CATEGORIES,
      priorities: PRIORITIES,
      types: TYPES,
      monthlyBudget: settings.monthlyBudget,
      canReview: [...WIDE_REVIEW_ROLES, ...LEAD_ROLES].includes(user.role),
      canManageProcurement: PROCUREMENT_ROLES.includes(user.role),
    };
  }

  async getReferenceImage(organizationId, user, id) {
    const { request } = await this.load(organizationId, user, id);
    if (!request.referenceImageKey && !request.referenceImageUrl) throw fail("This request has no photo.", 404);
    if (request.referenceImageProvider === "s3") {
      const file = await getFileContent(request.referenceImageKey, organizationId);
      return { buffer: file.buffer, contentType: file.contentType || "image/jpeg" };
    }
    const response = await fetch(request.referenceImageUrl);
    if (!response.ok) throw fail("The photo could not be loaded.", 404);
    return { buffer: Buffer.from(await response.arrayBuffer()), contentType: response.headers.get("content-type") || "image/jpeg" };
  }

  async create(organizationId, user, payload, file = null) {
    const employee = await getEmployeeForUser(organizationId, user.id);
    if (!employee) throw fail("Your employee profile was not found. Ask HR to complete your profile.", 404);

    const particulars = clean(payload.particulars, 160);
    const justification = clean(payload.justification, 500);
    if (!particulars) throw fail("Tell us what you need (item name).");
    if (!justification) throw fail("Add a short reason so your team lead can approve quickly.");
    const category = String(payload.category || "").toUpperCase();
    if (!CATEGORY_VALUES.includes(category)) throw fail("Choose a category.");
    const quantity = Number.parseInt(payload.quantity, 10);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1000) throw fail("Quantity must be between 1 and 1000.");
    const priority = PRIORITIES.includes(String(payload.priority).toUpperCase()) ? String(payload.priority).toUpperCase() : "NORMAL";
    const requestType = TYPES.includes(String(payload.requestType).toUpperCase()) ? String(payload.requestType).toUpperCase() : "NEW";
    const requiredBy = parseDay(payload.requiredBy, "Required-by date");
    if (requiredBy && requiredBy.getTime() < todayUtc().getTime() - 86400000) throw fail("Required-by date cannot be in the past.");
    const indicativePrice = parseAmount(payload.indicativePrice, "Indicative price");
    const referenceUrl = clean(payload.referenceUrl, 500);
    if (referenceUrl && !/^https?:\/\/\S+$/i.test(referenceUrl)) throw fail("Reference must be a link starting with http:// or https://.");

    const image = file?.buffer ? await storeReferenceImage(organizationId, file) : null;
    const discardImage = () => (image?.provider === "s3" ? deleteS3Object(image.key, organizationId).catch(() => {}) : null);

    let created = null;
    for (let attempt = 0; attempt < 4 && !created; attempt += 1) {
      try {
        created = await prisma.$transaction(async (tx) => {
          const last = await tx.companyRequest.aggregate({ where: { organizationId }, _max: { requestNo: true } });
          const request = await tx.companyRequest.create({
            data: {
              organizationId, requestNo: (last._max.requestNo || 0) + 1, requesterId: employee.id,
              departmentId: employee.departmentId || null, category, particulars, quantity, requiredBy, priority, requestType,
              specification: clean(payload.specification, 1500), justification, indicativePrice, referenceUrl,
              referenceImageProvider: image?.provider || null, referenceImageKey: image?.key || null, referenceImageUrl: image?.url || null,
            },
            include: INCLUDE,
          });
          await recordEvent(tx, { organizationId, requestId: request.id, user, action: "SUBMITTED", note: null });
          return request;
        });
      } catch (error) {
        if (error?.code !== "P2002" || attempt === 3) {
          await discardImage();
          throw error;
        } // otherwise a request number clash: retry
      }
    }

    const reference = `REQ-${String(created.requestNo).padStart(4, "0")}`;
    void approverUserIds(organizationId, employee, user.id).then((ids) => notifyUsers(
      organizationId, ids, "New company request",
      `${personName(employee)} requested ${quantity} × ${particulars} (${reference})${priority === "URGENT" ? " — marked urgent" : ""}. Open Requests to review it.`,
    )).catch(() => {});
    audit(user, organizationId, created, "CREATE", `${reference} raised: ${quantity} × ${particulars}`);
    return present(created, user, employee.id);
  }

  async list(organizationId, user, { scope = "all" } = {}) {
    const employee = await getEmployeeForUser(organizationId, user.id);
    const where = scope === "mine"
      ? { organizationId, requesterId: employee?.id || "__none__" }
      : await visibilityWhere(organizationId, user, employee);
    const LIMIT = 500;
    const rows = await prisma.companyRequest.findMany({ where, include: INCLUDE, orderBy: { createdAt: "desc" }, take: LIMIT + 1 });
    const truncated = rows.length > LIMIT;
    return { requests: rows.slice(0, LIMIT).map((row) => present(row, user, employee?.id)), truncated };
  }

  async get(organizationId, user, id) {
    const employee = await getEmployeeForUser(organizationId, user.id);
    const where = { ...(await visibilityWhere(organizationId, user, employee)), id };
    const row = await prisma.companyRequest.findFirst({
      where,
      include: { ...INCLUDE, events: { orderBy: { createdAt: "asc" } } },
    });
    if (!row) throw fail("Request not found.", 404);
    const { events, ...rest } = row;
    return { ...present(rest, user, employee?.id), events };
  }

  async load(organizationId, user, id) {
    const employee = await getEmployeeForUser(organizationId, user.id);
    const where = { ...(await visibilityWhere(organizationId, user, employee)), id };
    const request = await prisma.companyRequest.findFirst({ where, include: INCLUDE });
    if (!request) throw fail("Request not found.", 404);
    return { request, employee };
  }

  async decide(organizationId, user, id, { decision, note }) {
    const { request, employee } = await this.load(organizationId, user, id);
    const caps = capabilitiesFor(request, user, employee?.id);
    if (!OPEN_FOR_APPROVAL.includes(request.status)) throw fail("This request has already been decided.", 409);
    if (!caps.canDecide) {
      throw fail(caps.isOwner ? "You cannot approve your own request." : "Requests raised by staff accounts must be approved by an admin.", 403);
    }
    const action = String(decision || "").toUpperCase();
    const text = clean(note, 500);
    if (!["APPROVE", "REJECT", "REVIEW"].includes(action)) throw fail("Choose approve, reject or review.");
    if (action === "REJECT" && !text) throw fail("Give a short reason so the requester understands the decision.");

    const status = action === "APPROVE" ? "APPROVED" : action === "REJECT" ? "REJECTED" : "UNDER_REVIEW";
    const updated = await prisma.$transaction(async (tx) => {
      const claim = await tx.companyRequest.updateMany({
        where: { id, organizationId, status: { in: OPEN_FOR_APPROVAL } },
        data: {
          status, decisionNote: text,
          ...(action === "REVIEW" ? {} : { approvedById: employee?.id || null, approvedAt: new Date() }),
        },
      });
      if (!claim.count) throw fail("This request was just decided by someone else.", 409);
      await recordEvent(tx, { organizationId, requestId: id, user, action: status === "UNDER_REVIEW" ? "UNDER_REVIEW" : action === "APPROVE" ? "APPROVED" : "REJECTED", note: text });
      return tx.companyRequest.findUnique({ where: { id }, include: INCLUDE });
    });

    const requesterUser = await prisma.employee.findUnique({ where: { id: updated.requesterId }, select: { userId: true } });
    const reference = `REQ-${String(updated.requestNo).padStart(4, "0")}`;
    const messages = {
      APPROVED: `Your request ${reference} (${updated.particulars}) was approved. Admin will add the cost and delivery date.`,
      REJECTED: `Your request ${reference} (${updated.particulars}) was not approved. Reason: ${text}`,
      UNDER_REVIEW: `Your request ${reference} (${updated.particulars}) is under review.${text ? ` Note: ${text}` : ""}`,
    };
    await notifyUsers(organizationId, [requesterUser?.userId], `Request ${status.replace("_", " ").toLowerCase()}`, messages[status]);
    if (status === "APPROVED") {
      await notifyUsers(organizationId, await procurementUserIds(organizationId), "Request needs cost and delivery date",
        `${reference} — ${updated.quantity} × ${updated.particulars} was approved. Add the cost and delivery date.`);
    }
    audit(user, organizationId, updated, action === "APPROVE" ? "APPROVE" : action === "REJECT" ? "REJECT" : "UPDATE", `${reference} ${status.toLowerCase()}`);
    return present(updated, user, employee?.id);
  }

  async plan(organizationId, user, id, payload) {
    const { request, employee } = await this.load(organizationId, user, id);
    if (!capabilitiesFor(request, user, employee?.id).canPlan) throw fail("Only admin or finance can add cost and delivery details to an approved request.", 403);
    const finalCost = parseAmount(payload.finalCost, "Total cost", { required: true });
    const deliveryDate = parseDay(payload.deliveryDate, "Delivery date");
    if (!deliveryDate) throw fail("Delivery date is required.");
    const vendor = clean(payload.vendor, 120);
    const wasApproved = request.status === "APPROVED";
    const updated = await prisma.$transaction(async (tx) => {
      const claim = await tx.companyRequest.updateMany({
        where: { id, organizationId, status: { in: ["APPROVED", "SCHEDULED", "ORDERED"] } },
        data: { finalCost, deliveryDate, vendor, ...(wasApproved ? { status: "SCHEDULED" } : {}) },
      });
      if (!claim.count) throw fail("This request changed. Refresh and try again.", 409);
      await recordEvent(tx, { organizationId, requestId: id, user, action: "PLANNED", note: `Cost ₹${finalCost.toLocaleString("en-IN")}, delivery ${payload.deliveryDate}${vendor ? `, vendor ${vendor}` : ""}` });
      return tx.companyRequest.findUnique({ where: { id }, include: INCLUDE });
    });
    const owner = await prisma.employee.findUnique({ where: { id: updated.requesterId }, select: { userId: true } });
    await notifyUsers(organizationId, [owner?.userId], "Request scheduled",
      `REQ-${String(updated.requestNo).padStart(4, "0")} (${updated.particulars}) will be delivered by ${payload.deliveryDate}.`);
    audit(user, organizationId, updated, "UPDATE", `Cost and delivery set: ₹${finalCost}, ${payload.deliveryDate}`);
    return present(updated, user, employee?.id);
  }

  async advance(organizationId, user, id, { to, note }) {
    const { request, employee } = await this.load(organizationId, user, id);
    const caps = capabilitiesFor(request, user, employee?.id);
    const target = String(to || "").toUpperCase();
    if (target === "ORDERED" && !caps.canMarkOrdered) throw fail("Only a costed, scheduled request can be marked as ordered.", 409);
    if (target === "DELIVERED" && !caps.canMarkDelivered) throw fail("This request cannot be marked delivered yet.", 409);
    if (!["ORDERED", "DELIVERED"].includes(target)) throw fail("Choose ordered or delivered.");
    const text = clean(note, 300);
    const updated = await prisma.$transaction(async (tx) => {
      const claim = await tx.companyRequest.updateMany({
        where: { id, organizationId, status: { in: target === "ORDERED" ? ["SCHEDULED"] : ["SCHEDULED", "ORDERED"] } },
        data: target === "ORDERED" ? { status: "ORDERED", orderedAt: new Date() } : { status: "DELIVERED", deliveredAt: new Date() },
      });
      if (!claim.count) throw fail("This request changed. Refresh and try again.", 409);
      await recordEvent(tx, { organizationId, requestId: id, user, action: target, note: text });
      return tx.companyRequest.findUnique({ where: { id }, include: INCLUDE });
    });
    const owner = await prisma.employee.findUnique({ where: { id: updated.requesterId }, select: { userId: true } });
    await notifyUsers(organizationId, [owner?.userId], target === "ORDERED" ? "Request ordered" : "Request delivered",
      `REQ-${String(updated.requestNo).padStart(4, "0")} (${updated.particulars}) is ${target === "ORDERED" ? "ordered" : "delivered"}.`);
    audit(user, organizationId, updated, "UPDATE", `Marked ${target.toLowerCase()}`);
    return present(updated, user, employee?.id);
  }

  async cancel(organizationId, user, id, { note } = {}) {
    const { request, employee } = await this.load(organizationId, user, id);
    if (!capabilitiesFor(request, user, employee?.id).canCancel) throw fail("Only the requester can cancel, and only before approval.", 403);
    const updated = await prisma.$transaction(async (tx) => {
      const claim = await tx.companyRequest.updateMany({ where: { id, organizationId, status: { in: OPEN_FOR_APPROVAL } }, data: { status: "CANCELLED" } });
      if (!claim.count) throw fail("This request was already decided.", 409);
      await recordEvent(tx, { organizationId, requestId: id, user, action: "CANCELLED", note: clean(note, 300) });
      return tx.companyRequest.findUnique({ where: { id }, include: INCLUDE });
    });
    audit(user, organizationId, updated, "UPDATE", "Request cancelled by requester");
    return present(updated, user, employee?.id);
  }

  async setBudget(organizationId, user, monthlyBudget) {
    if (!PROCUREMENT_ROLES.includes(user.role)) throw fail("Only admin or finance can change the budget.", 403);
    const amount = parseAmount(monthlyBudget, "Monthly budget", { required: true });
    await prisma.companyRequestSettings.upsert({
      where: { organizationId },
      update: { monthlyBudget: amount },
      create: { organizationId, monthlyBudget: amount },
    });
    return { monthlyBudget: amount };
  }

  /** Dashboard numbers + the next-6-months fund plan. Money from admin cost is "committed"; estimates are "likely". */
  async summary(organizationId, user) {
    if (![...WIDE_REVIEW_ROLES, ...LEAD_ROLES].includes(user.role)) throw fail("You do not have access to request reports.", 403);
    const employee = await getEmployeeForUser(organizationId, user.id);
    const where = await visibilityWhere(organizationId, user, employee);
    const open = await prisma.companyRequest.findMany({
      where: { ...where, status: { in: ["SUBMITTED", "UNDER_REVIEW", "APPROVED", "SCHEDULED", "ORDERED"] } },
      select: {
        id: true, status: true, priority: true, createdAt: true, requiredBy: true, deliveryDate: true,
        finalCost: true, indicativePrice: true,
        requester: { select: { department: { select: { name: true } } } },
      },
      take: 2000,
    });
    const settings = await getSettings(organizationId);
    const now = todayUtc();
    const months = Array.from({ length: 6 }, (_, index) => {
      const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + index, 1));
      return { key: monthKey(date), label: date.toLocaleDateString("en-IN", { month: "short", year: "numeric", timeZone: "UTC" }), requests: 0, committed: 0, likely: 0 };
    });
    const byMonth = new Map(months.map((item) => [item.key, item]));
    const byTeam = new Map();
    const add = (team, amount) => byTeam.set(team, (byTeam.get(team) || 0) + amount);

    for (const item of open) {
      const committed = COMMITTED_STATUSES.includes(item.status) && item.finalCost !== null;
      const amount = committed ? money(item.finalCost) : money(item.indicativePrice) || 0;
      const day = committed ? item.deliveryDate : (item.requiredBy || item.createdAt);
      // Anything planned for the past still needs money now: count it in the current month.
      const bucket = byMonth.get(monthKey(day < now ? now : day));
      if (!bucket) continue;
      bucket.requests += 1;
      if (committed) bucket.committed += amount; else bucket.likely += amount;
      add(item.requester?.department?.name || "No team", amount);
    }
    const waiting = open.filter((item) => OPEN_FOR_APPROVAL.includes(item.status));
    const oldest = waiting.reduce((min, item) => (item.createdAt < min ? item.createdAt : min), new Date());
    const committedTotal = months.reduce((sum, item) => sum + item.committed, 0);
    const likelyTotal = months.reduce((sum, item) => sum + item.likely, 0);
    return {
      waitingForApproval: waiting.length,
      urgentWaiting: waiting.filter((item) => item.priority === "URGENT").length,
      oldestWaitingDays: waiting.length ? Math.floor((Date.now() - oldest.getTime()) / 86400000) : 0,
      approvedNeedingCost: open.filter((item) => item.status === "APPROVED").length,
      monthlyBudget: settings.monthlyBudget,
      thisMonth: { ...months[0], total: months[0].committed + months[0].likely },
      months: months.map((item) => ({ ...item, total: item.committed + item.likely })),
      next6Months: { committed: committedTotal, likely: likelyTotal, total: committedTotal + likelyTotal },
      byTeam: [...byTeam.entries()].map(([team, total]) => ({ team, total })).sort((a, b) => b.total - a.total),
    };
  }
}

module.exports = new CompanyRequestService();
