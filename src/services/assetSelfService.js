const prisma = require("../config/database");
const notificationService = require("./notification.service");

const DEFAULT_CATEGORIES = [
  ["IT & Electronics", null], ["Mobile & Accessories", null],
  ["Photography & Videography", null], ["Production Equipment", null],
  ["Digital Marketing", null], ["Office Equipment", null], ["Other Assets", null],
  ["Mobile Phones", "Mobile & Accessories"], ["Cases & Chargers", "Mobile & Accessories"],
  ["Camera", "Photography & Videography"], ["Video Cameras", "Photography & Videography"],
  ["Lenses", "Photography & Videography"], ["Tripods & Stands", "Photography & Videography"],
  ["Shoot Equipment", "Production Equipment"], ["Studio Lights", "Production Equipment"],
  ["LED Lights", "Production Equipment"], ["Light Stands", "Production Equipment"],
  ["Microphones & Audio", "Production Equipment"], ["Fans", "Office Equipment"],
  ["Table Fans", "Office Equipment"],
];
const ADMIN_ROLES = ["SUPER_ADMIN", "COMPANY_ADMIN", "HR"];
const httpError = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const approvalConfig = async (organizationId) => {
  const row = await prisma.assetSettings.findUnique({ where: { organizationId } });
  return { selfRegistration: true, personalRegistration: true, categoryRequests: true, approvalWorkflow: "MANAGER_ADMIN", ...(row?.config || {}) };
};

async function notifyEmployee(organizationId, employeeId, title, message) {
  const employee = await prisma.employee.findFirst({ where: { id: employeeId, organizationId }, select: { userId: true } });
  if (employee?.userId) await notificationService.createNotification({ organizationId, userId: employee.userId, title, message, type: "SYSTEM" });
}

async function ensureCategories(organizationId) {
  for (const [name, parentName] of DEFAULT_CATEGORIES) {
    const parent = parentName
      ? await prisma.assetCategory.findFirst({ where: { organizationId, name: parentName, parentId: null } })
      : null;
    const parentId = parent?.id || null;
    const exists = await prisma.assetCategory.findFirst({ where: { organizationId, name, parentId } });
    if (!exists) await prisma.assetCategory.create({ data: { organizationId, name, parentId } });
  }
}

class AssetSelfService {
  async categories(organizationId, includePending = false) {
    await ensureCategories(organizationId);
    return prisma.assetCategory.findMany({ where: { organizationId, ...(includePending ? {} : { active: true, approvalStatus: "APPROVED" }) }, orderBy: [{ parentId: "asc" }, { name: "asc" }] });
  }

  async saveCategory(organizationId, payload, user, id = null) {
    const existing = id ? await prisma.assetCategory.findFirst({ where: { id, organizationId } }) : null;
    if (id && !existing) throw httpError("Category not found.", 404);
    const name = String(payload.name ?? existing?.name ?? "").trim();
    if (!name || name.length > 100) throw httpError("Category name is required and must be at most 100 characters.");
    if (payload.parentId) {
      const parent = await prisma.assetCategory.findFirst({ where: { id: payload.parentId, organizationId, approvalStatus: "APPROVED", active: true } });
      if (!parent) throw httpError("Parent category was not found in this organization.", 404);
    }
    const data = { name, ...(payload.parentId !== undefined ? { parentId: payload.parentId || null } : {}), ...(Array.isArray(payload.fields) ? { fields: payload.fields } : {}) };
    if (id) {
      return prisma.assetCategory.update({ where: { id }, data: { ...data, active: payload.active ?? existing.active, ...(ADMIN_ROLES.includes(user.role) && ["APPROVED", "REJECTED"].includes(payload.approvalStatus) ? { approvalStatus: payload.approvalStatus } : {}) } });
    }
    const config = await approvalConfig(organizationId);
    if (!config.categoryRequests && !ADMIN_ROLES.includes(user.role)) throw httpError("Category requests are disabled for this organization.", 403);
    return prisma.assetCategory.create({ data: { organizationId, ...data, approvalStatus: ADMIN_ROLES.includes(user.role) ? "APPROVED" : "PENDING", requestedById: user.employee?.id || null } });
  }

  async submit(organizationId, employee, payload) {
    if (!employee) throw httpError("An employee profile is required to register an asset.", 404);
    const config = await approvalConfig(organizationId);
    if (!config.selfRegistration) throw httpError("Employee asset registration is disabled for this organization.", 403);
    const name = String(payload.name || "").trim();
    const categoryId = String(payload.categoryId || "");
    const category = categoryId ? await prisma.assetCategory.findFirst({ where: { id: categoryId, organizationId, active: true, approvalStatus: "APPROVED" } }) : null;
    const categoryName = category?.name || String(payload.category || "").trim();
    if (!name || !categoryName) throw httpError("Asset name and an approved category are required.");
    const ownershipType = String(payload.ownershipType || "EMPLOYEE_OWNED").toUpperCase();
    if (!["COMPANY_OWNED", "EMPLOYEE_OWNED", "RENTED"].includes(ownershipType)) throw httpError("Ownership type is invalid.");
    if (ownershipType === "EMPLOYEE_OWNED" && !config.personalRegistration) throw httpError("Personal asset registration is disabled.", 403);
    const quantity = Number(payload.quantity || 1);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1000) throw httpError("Quantity must be a whole number between 1 and 1000.");
    const purchaseCost = payload.purchaseCost == null || payload.purchaseCost === "" ? null : Number(payload.purchaseCost);
    if (purchaseCost != null && (!Number.isFinite(purchaseCost) || purchaseCost < 0)) throw httpError("Purchase value must be zero or more.");
    const condition = ["NEW", "EXCELLENT", "GOOD", "FAIR", "DAMAGED"].includes(payload.condition) ? payload.condition : "GOOD";
    const assetCode = `REG-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
    let stage = "ADMIN";
    if (config.approvalWorkflow === "AUTO") stage = null;
    else if (config.approvalWorkflow === "MANAGER" || config.approvalWorkflow === "MANAGER_ADMIN") stage = employee.reportingManagerId ? "MANAGER" : "ADMIN";
    const approved = !stage;
    const asset = await prisma.$transaction(async (tx) => {
      const created = await tx.asset.create({ data: {
        organizationId, assetCode, name, category: categoryName, subcategory: payload.subcategory ? String(payload.subcategory).slice(0, 100) : null,
        brand: payload.brand ? String(payload.brand).slice(0, 100) : null,
        modelNumber: payload.modelNumber ? String(payload.modelNumber).slice(0, 100) : null,
        serialNumber: payload.serialNumber ? String(payload.serialNumber).slice(0, 150) : null,
        assetIdentificationNumber: payload.assetIdentificationNumber ? String(payload.assetIdentificationNumber).slice(0, 150) : null,
        quantity, purchaseDate: payload.purchaseDate ? new Date(payload.purchaseDate) : null,
        purchaseCost, warrantyExpiry: payload.warrantyExpiry ? new Date(payload.warrantyExpiry) : null,
        condition,
        specifications: payload.specifications && typeof payload.specifications === "object" ? payload.specifications : undefined,
        notes: payload.notes ? String(payload.notes).slice(0, 4000) : null,
        ownershipType, approvalStatus: approved ? "APPROVED" : "PENDING", status: approved ? "ASSIGNED" : "AVAILABLE",
        usagePurpose: payload.usagePurpose ? String(payload.usagePurpose).slice(0, 500) : null,
        submittedById: employee.id, assignedToId: approved ? employee.id : null,
        assignedDate: approved ? new Date() : null, assignedCondition: approved ? condition : null,
        departmentId: employee.departmentId, branchId: employee.branchId, approvedAt: approved ? new Date() : null,
      } });
      if (!approved) {
        let approverId = null;
        if (stage === "MANAGER") approverId = employee.reportingManagerId;
        await tx.assetApproval.create({ data: { organizationId, assetId: created.id, stage, approverId } });
      } else {
        await tx.assetAssignment.create({ data: { organizationId, assetId: created.id, employeeId: employee.id, type: "ASSIGNMENT", conditionOnAssign: condition, assignedBy: "Employee self-registration", remarks: "Auto-approved self-registered asset" } });
      }
      return created;
    });
    if (!approved && stage === "MANAGER" && employee.reportingManagerId) await notifyEmployee(organizationId, employee.reportingManagerId, "Asset approval requested", `${employee.firstName} submitted ${asset.name} for review.`);
    return asset;
  }

  async myAssets(organizationId, employeeId) {
    return prisma.asset.findMany({ where: { organizationId, OR: [{ submittedById: employeeId }, { assignedToId: employeeId }] }, include: { approvals: { orderBy: { createdAt: "asc" } } }, orderBy: { createdAt: "desc" } });
  }

  async resubmit(organizationId, assetId, employee, payload) {
    const asset = await prisma.asset.findFirst({ where: { id: assetId, organizationId, submittedById: employee?.id, approvalStatus: { in: ["REJECTED", "CORRECTION_REQUIRED"] } } });
    if (!asset) throw httpError("This asset cannot be edited or resubmitted.", 404);
    const config = await approvalConfig(organizationId);
    if (!config.selfRegistration) throw httpError("Employee asset registration is disabled.", 403);
    const name = String(payload.name ?? asset.name).trim();
    if (!name) throw httpError("Asset name is required.");
    let stage = config.approvalWorkflow === "AUTO" ? null : config.approvalWorkflow === "ADMIN" ? "ADMIN" : employee.reportingManagerId ? "MANAGER" : "ADMIN";
    const updated = await prisma.$transaction(async (tx) => {
      const changed = await tx.asset.update({ where: { id: asset.id }, data: { name, notes: payload.notes === undefined ? asset.notes : String(payload.notes).slice(0, 4000), approvalStatus: stage ? "PENDING" : "APPROVED", rejectedReason: null, approvedAt: stage ? null : new Date() } });
      if (stage) await tx.assetApproval.create({ data: { organizationId, assetId: asset.id, stage, approverId: stage === "MANAGER" ? employee.reportingManagerId : null } });
      else {
        Object.assign(changed, await tx.asset.update({ where: { id: asset.id }, data: { assignedToId: employee.id, assignedDate: new Date(), assignedCondition: asset.condition, status: "ASSIGNED" } }));
        await tx.assetAssignment.create({ data: { organizationId, assetId: asset.id, employeeId: employee.id, type: "ASSIGNMENT", conditionOnAssign: asset.condition, assignedBy: "Employee self-registration", remarks: "Auto-approved resubmitted asset" } });
      }
      return changed;
    });
    return updated;
  }

  async approvals(organizationId, user) {
    const isAdmin = ADMIN_ROLES.includes(user.role);
    const employeeId = user.employee?.id;
    const approvals = await prisma.assetApproval.findMany({
      where: { organizationId, decision: "PENDING", ...(isAdmin ? {} : { stage: "MANAGER", approverId: employeeId || "__none__" }) },
      include: {
        asset: {
          include: {
            submittedBy: {
              select: { firstName: true, lastName: true, employeeCode: true, department: { select: { name: true } } },
            },
          },
        },
      },
      orderBy: { createdAt: "asc" },
    });
    // Keep a submitter out of their own review queue. The decide() guard below
    // remains the authority check; this filter prevents the UI from offering an
    // action that can never succeed.
    return employeeId ? approvals.filter((approval) => approval.asset.submittedById !== employeeId) : approvals;
  }

  async decide(organizationId, approvalId, user, action, comment) {
    const approval = await prisma.assetApproval.findFirst({ where: { id: approvalId, organizationId, decision: "PENDING" }, include: { asset: true } });
    if (!approval) throw httpError("Pending approval not found.", 404);
    const isAdmin = ADMIN_ROLES.includes(user.role);
    if (approval.stage === "ADMIN" && !isAdmin) throw httpError("Only HR or an organization admin can complete this approval.", 403);
    if (approval.stage === "MANAGER" && !isAdmin && approval.approverId !== user.employee?.id) throw httpError("This approval is assigned to another manager.", 403);
    if (approval.asset.submittedById === user.employee?.id) throw httpError("You cannot approve your own asset submission.", 403);
    const normalized = String(action || "").toUpperCase();
    if (!["APPROVE", "REJECT", "CORRECTION"].includes(normalized)) throw httpError("Decision must be APPROVE, REJECT or CORRECTION.");
    if (normalized !== "APPROVE" && !String(comment || "").trim()) throw httpError("Add a comment when rejecting or requesting corrections.");
    const workflow = (await approvalConfig(organizationId)).approvalWorkflow;
    const nextStage = normalized === "APPROVE" && approval.stage === "MANAGER" && workflow === "MANAGER_ADMIN" ? "ADMIN" : null;
    const finalStatus = normalized === "REJECT" ? "REJECTED" : normalized === "CORRECTION" ? "CORRECTION_REQUIRED" : nextStage ? "PENDING" : "APPROVED";
    const updated = await prisma.$transaction(async (tx) => {
      await tx.assetApproval.update({ where: { id: approval.id }, data: { decision: normalized, comment: comment ? String(comment).slice(0, 2000) : null, decidedAt: new Date() } });
      if (nextStage) await tx.assetApproval.create({ data: { organizationId, assetId: approval.assetId, stage: nextStage } });
      const asset = await tx.asset.update({ where: { id: approval.assetId }, data: { approvalStatus: finalStatus, approvedAt: finalStatus === "APPROVED" ? new Date() : null, rejectedReason: normalized === "REJECT" || normalized === "CORRECTION" ? String(comment).slice(0, 2000) : null } });
      if (finalStatus === "APPROVED" && asset.submittedById && !asset.assignedToId) {
        Object.assign(asset, await tx.asset.update({ where: { id: asset.id }, data: { assignedToId: asset.submittedById, assignedDate: new Date(), assignedCondition: asset.condition, status: "ASSIGNED" } }));
        await tx.assetAssignment.create({ data: { organizationId, assetId: asset.id, employeeId: asset.submittedById, type: "ASSIGNMENT", conditionOnAssign: asset.condition, assignedBy: "Asset approval", remarks: "Assigned to employee after self-registration approval" } });
      }
      return asset;
    });
    if (approval.asset.submittedById) await notifyEmployee(organizationId, approval.asset.submittedById, `Asset ${finalStatus.toLowerCase().replaceAll("_", " ")}`, `${approval.asset.name}: ${comment || (nextStage ? "Manager approved; awaiting HR/Admin review." : "Your submission was approved.")}`);
    return updated;
  }

  async settings(organizationId, payload) {
    const allowed = ["selfRegistration", "personalRegistration", "categoryRequests", "approvalWorkflow", "mandatoryPhotos", "mandatorySerialNumbers", "checkoutEnabled", "exitClearanceEnabled"];
    const config = await approvalConfig(organizationId);
    for (const key of allowed) if (payload[key] !== undefined) config[key] = payload[key];
    if (!["AUTO", "MANAGER", "ADMIN", "MANAGER_ADMIN"].includes(config.approvalWorkflow)) throw httpError("Unsupported approval workflow.");
    return prisma.assetSettings.upsert({ where: { organizationId }, create: { organizationId, config }, update: { config } });
  }
  getSettings(organizationId) { return approvalConfig(organizationId); }
}

module.exports = new AssetSelfService();
