const prisma = require("../config/database");
const {
  organizationLogoUrl,
  presentOrganizationImage,
} = require("../utils/privateMediaUrls");
const { uploadBuffer, deleteImage } = require("../config/cloudinary");
const { uploadBuffer: uploadS3Buffer, getFileContent, deleteObject: deleteS3Object } = require("../config/s3");
const { assertRealImage } = require("../middleware/upload.middleware");
const { assertStorageAvailable, addStorageObject, removeStorageObject } = require("./storage-quota.service");
const ssoService = require("./sso.service");
const { isValidTimeZone } = require("../utils/datetime");
const { ASSET_FIELDS: EXIT_ASSET_FIELDS, DEFAULT_EXIT_DOCUMENT_TEMPLATES, normalizeExitDocumentTemplates, presentExitDocumentTemplates } = require("../utils/exitDocumentTemplate");
const HR_ACCESS_AREAS = ["DASHBOARD", "ATTENDANCE", "EMPLOYEES", "ROLES", "APPROVALS", "ONBOARDING", "PAYROLL", "REPORTS", "AUDIT", "ANNOUNCEMENTS", "BRANCHES", "POLICIES", "SHOOTS"];
const DEFAULT_HR_ACCESS = Object.fromEntries(HR_ACCESS_AREAS.map((area) => [area, true]));
const DEFAULT_EMPLOYEE_ACCESS = { DASHBOARD: true, ATTENDANCE: true, EMPLOYEES: false, ROLES: false, APPROVALS: false, ONBOARDING: false, PAYROLL: true, REPORTS: false, ANNOUNCEMENTS: true, BRANCHES: false, POLICIES: false, SHOOTS: true };
const DEFAULT_ROLE_ACCESS = { MANAGER: DEFAULT_HR_ACCESS, HR: DEFAULT_HR_ACCESS, EMPLOYEE: DEFAULT_EMPLOYEE_ACCESS };
const DEFAULT_MANDATORY_PROFILE_FIELDS = ["gender", "dateOfBirth", "dateOfJoining", "designation", "employmentType", "branchId", "departmentId", "shiftId", "address", "emergencyContactName", "emergencyContactPhone", "bankName", "bankAccountNumber", "bankIfsc", "ctc"];
const MANDATORY_PROFILE_FIELD_OPTIONS = new Set(["gender", "bloodGroup", "maritalStatus", "dateOfBirth", "dateOfJoining", "designation", "employmentType", "branchId", "departmentId", "shiftId", "address", "emergencyContactName", "emergencyContactPhone", "personalEmail", "bankName", "bankAccountNumber", "bankIfsc", "ctc"]);
const EMPLOYEE_DOCUMENT_TYPES = ["AADHAAR", "PAN", "PASSPORT", "DRIVING_LICENCE", "EDUCATION_CERTIFICATE", "EXPERIENCE_LETTER", "OFFER_LETTER", "EMPLOYMENT_CONTRACT", "BANK_DOCUMENT", "OTHER"];
const DEFAULT_MANDATORY_EMPLOYEE_DOCUMENTS = ["AADHAAR", "PAN", "EDUCATION_CERTIFICATE", "BANK_DOCUMENT"];

const normalizeRoleAccess = (stored) => {
  const source = stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
  const result = {};
  for (const role of ["MANAGER", "HR", "EMPLOYEE"]) {
    const defaults = DEFAULT_ROLE_ACCESS[role];
    const incoming = source[role] && typeof source[role] === "object" ? source[role] : {};
    result[role] = Object.fromEntries(HR_ACCESS_AREAS.map((area) => [area, incoming[area] === undefined ? defaults[area] === true : incoming[area] === true]));
  }
  return result;
};

const presentOrganization = (organization) => {
  if (!organization) return organization;
  const { ssoClientSecretCiphertext, unlockCode, logoStorageKey, ...safe } = organization;
  const storedAccess = organization.hrAccess && typeof organization.hrAccess === "object" ? organization.hrAccess : {};
  const hrAccess = Object.fromEntries(HR_ACCESS_AREAS.map((area) => [area, storedAccess[area] === undefined ? true : storedAccess[area] === true]));
  const configuredProfileFields = Array.isArray(storedAccess.MANDATORY_PROFILE_FIELDS) ? storedAccess.MANDATORY_PROFILE_FIELDS.filter((field) => MANDATORY_PROFILE_FIELD_OPTIONS.has(field)) : DEFAULT_MANDATORY_PROFILE_FIELDS;
  const configuredDocumentTypes = Array.isArray(storedAccess.MANDATORY_EMPLOYEE_DOCUMENTS) ? storedAccess.MANDATORY_EMPLOYEE_DOCUMENTS.filter((type) => EMPLOYEE_DOCUMENT_TYPES.includes(type)) : DEFAULT_MANDATORY_EMPLOYEE_DOCUMENTS;
  const customEmployeeDocuments = Array.isArray(storedAccess.CUSTOM_EMPLOYEE_DOCUMENTS) ? storedAccess.CUSTOM_EMPLOYEE_DOCUMENTS : [];
  return { ...presentOrganizationImage(safe), hrAccess, roleAccess: normalizeRoleAccess(storedAccess.ROLE_ACCESS), mandatoryProfileFields: configuredProfileFields, mandatoryEmployeeDocuments: configuredDocumentTypes, customEmployeeDocuments, sso: ssoService.getConfiguration(organization) };
};

async function getSettings(organizationId) {
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    include: { subscription: true },
  });
  if (!org) {
    const err = new Error("Organization not found");
    err.statusCode = 404;
    throw err;
  }
  return presentOrganization(org);
}

async function updateSettings(organizationId, payload, actor = {}) {
  const data = {};
  if (actor.role === "HR") {
    const unsupported = Object.keys(payload || {}).filter((key) => !["hrAccess", "roleAccess", "mandatoryProfileFields", "mandatoryEmployeeDocuments"].includes(key));
    if (unsupported.length) throw Object.assign(new Error("HR can update role permissions only."), { statusCode: 403 });
  }
  if (actor.role === "MANAGER") {
    const unsupported = Object.keys(payload || {}).filter((key) => !["mandatoryProfileFields", "mandatoryEmployeeDocuments"].includes(key));
    if (unsupported.length) throw Object.assign(new Error("Managers can update mandatory profile fields only."), { statusCode: 403 });
  }
  if (payload.customEmployeeDocuments !== undefined && !["SUPER_ADMIN", "COMPANY_ADMIN"].includes(actor.role)) {
    throw Object.assign(new Error("Only Company Admin can create custom employee documents."), { statusCode: 403 });
  }
  const currentAccess = await prisma.organization.findUnique({ where: { id: organizationId }, select: { hrAccess: true } });
  const existingAccess = currentAccess?.hrAccess && typeof currentAccess.hrAccess === "object" ? currentAccess.hrAccess : {};
  if (payload.hrAccess !== undefined) {
    if (!payload.hrAccess || typeof payload.hrAccess !== "object" || Array.isArray(payload.hrAccess)) throw Object.assign(new Error("HR access settings must be an object."), { statusCode: 400 });
    const next = {};
    for (const area of HR_ACCESS_AREAS) if (payload.hrAccess[area] !== undefined) next[area] = payload.hrAccess[area] === true;
    data.hrAccess = { ...existingAccess, ...DEFAULT_HR_ACCESS, ...next };
  }
  if (payload.roleAccess !== undefined) {
    if (!payload.roleAccess || typeof payload.roleAccess !== "object" || Array.isArray(payload.roleAccess)) throw Object.assign(new Error("Role access settings must be an object."), { statusCode: 400 });
    const roleAccess = normalizeRoleAccess(payload.roleAccess);
    data.hrAccess = { ...(data.hrAccess || existingAccess), ROLE_ACCESS: roleAccess };
  }
  if (payload.mandatoryProfileFields !== undefined) {
    if (!Array.isArray(payload.mandatoryProfileFields)) throw Object.assign(new Error("Mandatory profile fields must be an array."), { statusCode: 400 });
    const fields = [...new Set(payload.mandatoryProfileFields.map((field) => String(field)))];
    const invalid = fields.filter((field) => !MANDATORY_PROFILE_FIELD_OPTIONS.has(field));
    if (invalid.length) throw Object.assign(new Error(`Unsupported profile field: ${invalid[0]}`), { statusCode: 400 });
    data.hrAccess = { ...(data.hrAccess || existingAccess), MANDATORY_PROFILE_FIELDS: fields };
  }
  if (payload.mandatoryEmployeeDocuments !== undefined) {
    if (!Array.isArray(payload.mandatoryEmployeeDocuments)) throw Object.assign(new Error("Mandatory employee documents must be an array."), { statusCode: 400 });
    const types = [...new Set(payload.mandatoryEmployeeDocuments.map((type) => String(type).trim().toUpperCase()))];
    const customTypes = Array.isArray(payload.customEmployeeDocuments)
      ? payload.customEmployeeDocuments.map((item) => String(item?.type || "").trim().toUpperCase())
      : Array.isArray(existingAccess.CUSTOM_EMPLOYEE_DOCUMENTS)
        ? existingAccess.CUSTOM_EMPLOYEE_DOCUMENTS.map((item) => String(item?.type || "").trim().toUpperCase())
        : [];
    const invalid = types.filter((type) => !EMPLOYEE_DOCUMENT_TYPES.includes(type) && !customTypes.includes(type));
    if (invalid.length) throw Object.assign(new Error(`Unsupported document type: ${invalid[0]}`), { statusCode: 400 });
    data.hrAccess = { ...(data.hrAccess || existingAccess), MANDATORY_EMPLOYEE_DOCUMENTS: types };
  }
  if (payload.customEmployeeDocuments !== undefined) {
    if (!Array.isArray(payload.customEmployeeDocuments)) throw Object.assign(new Error("Custom employee documents must be an array."), { statusCode: 400 });
    const seen = new Set();
    const custom = payload.customEmployeeDocuments.map((item) => {
      const label = String(item?.label || "").trim();
      const type = String(item?.type || `CUSTOM_${label}`).trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
      const key = type.startsWith("CUSTOM_") ? type : `CUSTOM_${type}`;
      if (!label || label.length > 80 || !/^CUSTOM_[A-Z0-9_]+$/.test(key) || seen.has(key)) throw Object.assign(new Error("Each custom document needs a unique valid name."), { statusCode: 400 });
      seen.add(key);
      return { type: key, label, description: String(item?.description || "Additional employee document").trim().slice(0, 160), hasExpiry: item?.hasExpiry === true, kpiPoints: Math.min(100, Math.max(0, Math.round(Number(item?.kpiPoints) || 0))) };
    });
    data.hrAccess = { ...(data.hrAccess || existingAccess), CUSTOM_EMPLOYEE_DOCUMENTS: custom };
  }
  if (payload.requireAdminTwoFactor !== undefined) {
    const enable = payload.requireAdminTwoFactor === true || payload.requireAdminTwoFactor === "true";
    // Turning the policy on would immediately lock out an admin who has not
    // set up 2FA, including the one flipping the switch.
    if (enable && actor.role === "COMPANY_ADMIN" && !actor.twoFactorEnabled) {
      throw Object.assign(
        new Error("Turn on two-step verification for your own account before requiring it for all admins."),
        { statusCode: 400 },
      );
    }
    data.requireAdminTwoFactor = enable;
  }
  if (payload.name !== undefined) data.name = String(payload.name).trim();
  if (payload.email !== undefined) data.email = payload.email ? String(payload.email).trim().toLowerCase() : null;
  if (payload.phone !== undefined) data.phone = payload.phone ? String(payload.phone).trim() : null;
  if (payload.address !== undefined) data.address = payload.address ? String(payload.address).trim() : null;
  if (payload.taxId !== undefined) data.taxId = payload.taxId ? String(payload.taxId).trim() : null;
  if (payload.timezone !== undefined) {
    const timezone = String(payload.timezone).trim() || "UTC";
    // An unknown zone silently falls back to UTC everywhere, so refuse it here instead.
    if (!isValidTimeZone(timezone)) {
      throw Object.assign(new Error("Timezone is not a valid IANA name, e.g. Asia/Kolkata."), { statusCode: 400 });
    }
    data.timezone = timezone;
  }
  if (payload.currency !== undefined) data.currency = String(payload.currency).trim() || "INR";
  if (payload.logoUrl !== undefined) {
    const url = payload.logoUrl ? String(payload.logoUrl).trim() : null;
    // Only plain https image links; never javascript:, data: or http: URLs.
    if (url && !/^https:\/\/[^\s"'<>]+$/i.test(url)) {
      throw Object.assign(new Error("Logo must be an https link or an uploaded image."), { statusCode: 400 });
    }
    data.logoUrl = url;
    data.logoStorageProvider = "cloudinary";
    data.logoStorageKey = null;
  }
  const updated = await prisma.organization.update({
    where: { id: organizationId },
    data,
    include: { subscription: true },
  });
  if (payload.sso !== undefined) {
    await ssoService.updateConfiguration(organizationId, payload.sso || {});
  }
  const current = payload.sso !== undefined
    ? await prisma.organization.findUnique({ where: { id: organizationId }, include: { subscription: true } })
    : updated;
  return presentOrganization(current);
}

/** Stores an uploaded company logo and returns the updated organization. */
async function uploadLogo(organizationId, file) {
  if (!file?.buffer) throw Object.assign(new Error("Choose an image to upload."), { statusCode: 400 });
  assertRealImage(file); // real image bytes, not just a claimed type
  await assertStorageAvailable(organizationId, file.size || file.buffer.length);
  const useS3 = String(process.env.STORAGE_PROVIDER || "").toLowerCase() === "s3";
  const current = await prisma.organization.findUnique({ where: { id: organizationId }, select: { logoStorageKey: true } });
  let result;
  if (useS3) {
    result = await uploadS3Buffer(file.buffer, { organizationId, folder: "branding", contentType: file.mimetype || "image/png" });
    try {
      const updated = await prisma.organization.update({ where: { id: organizationId }, data: { logoUrl: null, logoStorageProvider: "s3", logoStorageKey: result.key }, include: { subscription: true } });
      await addStorageObject({ organizationId, provider: "s3", storageKey: result.key, bytes: result.bytes || file.buffer.length, mimeType: file.mimetype, purpose: "branding" });
      if (current?.logoStorageKey) await deleteS3Object(current.logoStorageKey, organizationId).catch(() => {});
      return presentOrganization(updated);
    } catch (error) {
      await deleteS3Object(result.key, organizationId).catch(() => {});
      throw error;
    }
  }
  try {
    result = await uploadBuffer(file.buffer, { folder: `workpulse/${organizationId}/branding`, resource_type: "image" });
  } catch (cause) {
    const error = new Error(cause?.statusCode === 503 ? "Image storage is not configured on the server." : "Logo upload failed. Please try again.");
    error.statusCode = cause?.statusCode === 503 ? 503 : 502;
    throw error;
  }
  const updated = await prisma.organization.update({
    where: { id: organizationId },
    data: { logoUrl: result.secure_url || result.url, logoStorageProvider: "cloudinary", logoStorageKey: null },
    include: { subscription: true },
  });
  await addStorageObject({ organizationId, provider: "cloudinary", storageKey: result.public_id, bytes: result.bytes || file.buffer.length, mimeType: file.mimetype, purpose: "branding" });
  return presentOrganization(updated);
}

async function removeLogo(organizationId) {
  const current = await prisma.organization.findUnique({ where: { id: organizationId }, select: { logoStorageKey: true } });
  if (current?.logoStorageKey) await deleteS3Object(current.logoStorageKey, organizationId).catch(() => {});
  const updated = await prisma.organization.update({ where: { id: organizationId }, data: { logoUrl: null, logoStorageKey: null }, include: { subscription: true } });
  return presentOrganization(updated);
}

async function getLogoFile(organizationId) {
  const organization = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { logoStorageKey: true },
  });
  if (!organization?.logoStorageKey) {
    const error = new Error("Organization logo not found");
    error.statusCode = 404;
    throw error;
  }
  return getFileContent(organization.logoStorageKey, organizationId);
}

async function getExitDocumentTemplates(organizationId) {
  const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { hrAccess: true } });
  return presentExitDocumentTemplates(org?.hrAccess?.EXIT_DOCUMENT_TEMPLATES || DEFAULT_EXIT_DOCUMENT_TEMPLATES);
}

async function updateExitDocumentTemplates(organizationId, payload) {
  const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { hrAccess: true } });
  const hrAccess = org?.hrAccess && typeof org.hrAccess === "object" ? org.hrAccess : {};
  const current = normalizeExitDocumentTemplates(hrAccess.EXIT_DOCUMENT_TEMPLATES || DEFAULT_EXIT_DOCUMENT_TEMPLATES);
  const incoming = payload && typeof payload === "object" ? payload : {};
  const resetToDefaults = Object.keys(incoming).length === 0;
  const base = resetToDefaults ? DEFAULT_EXIT_DOCUMENT_TEMPLATES : current;
  const branding = { ...base.branding, ...(incoming.branding || {}) };
  // Images change only through the upload and remove endpoints; the editor sends back the presented route.
  for (const field of Object.values(EXIT_ASSET_FIELDS)) {
    const value = incoming.branding?.[field];
    if (value === undefined || (typeof value === "string" && value.startsWith("/api/organization/exit-document-assets/"))) branding[field] = current.branding[field];
  }
  const templates = normalizeExitDocumentTemplates({ ...base, ...incoming, branding });
  await prisma.organization.update({ where: { id: organizationId }, data: { hrAccess: { ...hrAccess, EXIT_DOCUMENT_TEMPLATES: templates } } });
  return presentExitDocumentTemplates(templates);
}

const exitAssetField = (kind) => {
  if (Object.prototype.hasOwnProperty.call(EXIT_ASSET_FIELDS, kind)) return EXIT_ASSET_FIELDS[kind];
  throw Object.assign(new Error("Asset type must be signature, stamp, background, header, or footer."), { statusCode: 400 });
};

const cloudinaryPublicId = (reference) => {
  if (!String(reference || "").startsWith("https://res.cloudinary.com/")) return null;
  const match = String(reference).match(/\/upload\/(?:v\d+\/)?(.+?)(?:\.[a-z0-9]+)?(?:\?.*)?$/i);
  return match?.[1] || null;
};

async function cleanupExitDocumentAsset(organizationId, reference) {
  if (reference?.startsWith("s3://")) {
    const key = reference.replace(/^s3:\/\/[^/]+\//, "");
    await deleteS3Object(key, organizationId).catch(() => {});
    await removeStorageObject({ organizationId, provider: "s3", storageKey: key }).catch(() => {});
    return;
  }
  const publicId = cloudinaryPublicId(reference);
  if (publicId) {
    await deleteImage(publicId, { resource_type: "image" }).catch(() => {});
    await removeStorageObject({ organizationId, provider: "cloudinary", storageKey: publicId }).catch(() => {});
  }
}

async function uploadExitDocumentAsset(organizationId, kind, file) {
  const field = exitAssetField(kind);
  if (!file?.buffer) throw Object.assign(new Error("Choose an image to upload."), { statusCode: 400 });
  if (["background", "header", "footer"].includes(kind) && !["image/jpeg", "image/png", "image/webp"].includes(file.mimetype)) {
    throw Object.assign(new Error("Letterhead images must be PNG, JPG, or WEBP."), { statusCode: 415 });
  }
  assertRealImage(file);
  await assertStorageAvailable(organizationId, file.buffer.length);
  const useS3 = String(process.env.STORAGE_PROVIDER || "").toLowerCase() === "s3";
  let uploaded;
  let reference;
  let provider;
  let storageKey;
  if (useS3) {
    uploaded = await uploadS3Buffer(file.buffer, { organizationId, folder: "branding", contentType: file.mimetype });
    provider = "s3";
    storageKey = uploaded.key;
    reference = `s3://${uploaded.bucket}/${uploaded.key}`;
  } else {
    try {
      uploaded = await uploadBuffer(file.buffer, { folder: `workpulse/${organizationId}/exit-documents`, resource_type: "image" });
    } catch (cause) {
      throw Object.assign(new Error(cause?.statusCode === 503 ? "Image storage is not configured on the server." : "Image upload failed. Please try again."), { statusCode: cause?.statusCode === 503 ? 503 : 502 });
    }
    provider = "cloudinary";
    storageKey = uploaded.public_id;
    reference = uploaded.secure_url || uploaded.url;
  }
  const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { hrAccess: true } });
  const hrAccess = org?.hrAccess && typeof org.hrAccess === "object" ? org.hrAccess : {};
  const templates = normalizeExitDocumentTemplates(hrAccess.EXIT_DOCUMENT_TEMPLATES || DEFAULT_EXIT_DOCUMENT_TEMPLATES);
  const previous = templates.branding[field];
  templates.branding[field] = reference;
  try {
    await addStorageObject({ organizationId, provider, storageKey, bytes: uploaded.bytes || file.buffer.length, mimeType: file.mimetype, purpose: `exit-document-${kind}` });
    await prisma.organization.update({ where: { id: organizationId }, data: { hrAccess: { ...hrAccess, EXIT_DOCUMENT_TEMPLATES: templates } } });
  } catch (error) {
    await removeStorageObject({ organizationId, provider, storageKey }).catch(() => {});
    if (provider === "s3") await deleteS3Object(storageKey, organizationId).catch(() => {});
    else if (provider === "cloudinary") await deleteImage(storageKey, { resource_type: "image" }).catch(() => {});
    throw error;
  }
  if (previous && previous !== reference) await cleanupExitDocumentAsset(organizationId, previous);
  return { url: presentExitDocumentTemplates(templates).branding[field] };
}

async function getExitDocumentAsset(organizationId, kind) {
  const field = exitAssetField(kind);
  const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { hrAccess: true } });
  const templates = normalizeExitDocumentTemplates(org?.hrAccess?.EXIT_DOCUMENT_TEMPLATES || DEFAULT_EXIT_DOCUMENT_TEMPLATES);
  const reference = templates.branding[field];
  const match = reference.match(/^s3:\/\/[^/]+\/(.+)$/);
  if (!match) throw Object.assign(new Error("Exit document image not found."), { statusCode: 404 });
  return getFileContent(match[1], organizationId);
}

async function removeExitDocumentAsset(organizationId, kind) {
  const field = exitAssetField(kind);
  const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { hrAccess: true } });
  const hrAccess = org?.hrAccess && typeof org.hrAccess === "object" ? org.hrAccess : {};
  const templates = normalizeExitDocumentTemplates(hrAccess.EXIT_DOCUMENT_TEMPLATES || DEFAULT_EXIT_DOCUMENT_TEMPLATES);
  const previous = templates.branding[field];
  templates.branding[field] = "";
  await prisma.organization.update({ where: { id: organizationId }, data: { hrAccess: { ...hrAccess, EXIT_DOCUMENT_TEMPLATES: templates } } });
  if (previous) await cleanupExitDocumentAsset(organizationId, previous);
  return presentExitDocumentTemplates(templates);
}

const CELEBRATION_KINDS = ["Birthday", "Work anniversary", "New joiner"];
const BACKGROUND_FIELDS = ["background", "portraitBackground"];
const CELEBRATION_STYLES = new Set(["default", "sunrise", "midnight", "royalPortrait", "royalLandscape", "elegant", "confetti", "photoFrame"]);

/** Where an uploaded design takes the photo, as fractions of the card. */
function photoCircle(value) {
  const { cx, cy, r } = value || {};
  if (![cx, cy, r].every((n) => Number.isFinite(n) && n >= 0 && n <= 1) || r === 0) return null;
  return { cx, cy, r };
}

function normalizeCelebrationTemplates(value) {
  const source = value && typeof value === "object" ? value : {};
  return Object.fromEntries(CELEBRATION_KINDS.map((kind) => {
    const raw = source[kind] && typeof source[kind] === "object" ? source[kind] : {};
    const orientation = raw.orientation === "portrait" ? "portrait" : "landscape";
    const royal = raw.styleId === "royalPortrait" && orientation === "portrait";
    const stored = (value) => (typeof value === "string" && value.startsWith("s3://") ? value : null);
    // Each orientation has its own picture. Before that there was one, which belongs to the orientation then in use.
    const legacy = !("portraitBackground" in raw) && orientation === "portrait";
    return [kind, {
      styleId: CELEBRATION_STYLES.has(raw.styleId)
        && (raw.styleId !== "royalPortrait" || orientation === "portrait")
        && (raw.styleId !== "royalLandscape" || orientation === "landscape") ? raw.styleId : "default",
      background: legacy ? null : stored(raw.background),
      portraitBackground: stored(legacy ? raw.background : raw.portraitBackground),
      orientation,
      format: royal && raw.format === "status" ? "status" : "card",
      circle: photoCircle(raw.circle),
      portraitCircle: photoCircle(raw.portraitCircle),
      showName: raw.showName === true,
      variant: raw.variant === "celebration" ? "celebration" : "announcement",
    }];
  }));
}

async function presentCelebrationTemplates(organizationId, templates) {
  const presented = {};
  for (const kind of CELEBRATION_KINDS) {
    const template = templates[kind];
    presented[kind] = { ...template };
    for (const field of BACKGROUND_FIELDS) {
      presented[kind][field] = null;
      const match = String(template[field] || "").match(/^s3:\/\/[^/]+\/(.+)$/);
      if (!match) continue;
      try {
        const file = await getFileContent(match[1], organizationId);
        presented[kind][field] = `data:${file.contentType};base64,${file.buffer.toString("base64")}`;
      } catch (error) {
        if (error?.$metadata?.httpStatusCode !== 404) throw error;
      }
    }
  }
  return presented;
}

async function getCelebrationTemplates(organizationId) {
  const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { hrAccess: true } });
  const raw = org?.hrAccess?.CELEBRATION_TEMPLATES;
  return { saved: org?.hrAccess?.CELEBRATION_TEMPLATES_SAVED === true, templates: await presentCelebrationTemplates(organizationId, normalizeCelebrationTemplates(raw)) };
}

async function updateCelebrationTemplates(organizationId, payload) {
  const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { hrAccess: true } });
  const hrAccess = org?.hrAccess && typeof org.hrAccess === "object" ? org.hrAccess : {};
  const current = normalizeCelebrationTemplates(hrAccess.CELEBRATION_TEMPLATES);
  const incoming = payload && typeof payload === "object" ? payload : {};
  const removed = [];
  const nextValues = {};
  for (const kind of CELEBRATION_KINDS) {
    const item = incoming[kind] && typeof incoming[kind] === "object" ? incoming[kind] : {};
    nextValues[kind] = { ...current[kind], ...item };
    // The client may only clear a picture; a new one arrives through the upload endpoint.
    for (const field of BACKGROUND_FIELDS) {
      const clear = Object.prototype.hasOwnProperty.call(item, field) && item[field] === null;
      if (clear) removed.push(current[kind][field]);
      nextValues[kind][field] = clear ? null : current[kind][field];
    }
  }
  const next = normalizeCelebrationTemplates(nextValues);
  await prisma.organization.update({ where: { id: organizationId }, data: { hrAccess: { ...hrAccess, CELEBRATION_TEMPLATES: next, CELEBRATION_TEMPLATES_SAVED: true } } });
  for (const reference of removed) {
    const match = String(reference || "").match(/^s3:\/\/[^/]+\/(.+)$/);
    if (!match) continue;
    await deleteS3Object(match[1], organizationId).catch(() => {});
    await removeStorageObject({ organizationId, provider: "s3", storageKey: match[1] }).catch(() => {});
  }
  return presentCelebrationTemplates(organizationId, next);
}

async function uploadCelebrationBackground(organizationId, kind, file, orientation) {
  if (!CELEBRATION_KINDS.includes(kind)) throw Object.assign(new Error("Unknown celebration type."), { statusCode: 400 });
  if (!file?.buffer || !["image/jpeg", "image/png", "image/webp"].includes(file.mimetype)) throw Object.assign(new Error("Choose a valid JPG, PNG, or WEBP background."), { statusCode: 415 });
  assertRealImage(file);
  const contentType = file.mimetype;
  const buffer = file.buffer;
  if (!buffer.length || buffer.length > 2 * 1024 * 1024) throw Object.assign(new Error("Celebration backgrounds must be under 2 MB."), { statusCode: 413 });
  await assertStorageAvailable(organizationId, buffer.length);
  const uploaded = await uploadS3Buffer(buffer, { organizationId, folder: "branding", contentType });
  const reference = `s3://${uploaded.bucket}/${uploaded.key}`;
  try {
    const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { hrAccess: true } });
    const hrAccess = org?.hrAccess && typeof org.hrAccess === "object" ? org.hrAccess : {};
    const templates = normalizeCelebrationTemplates(hrAccess.CELEBRATION_TEMPLATES);
    const field = orientation === "portrait" ? "portraitBackground" : "background";
    const previous = templates[kind][field];
    templates[kind][field] = reference;
    await addStorageObject({ organizationId, provider: "s3", storageKey: uploaded.key, bytes: uploaded.bytes || buffer.length, mimeType: contentType, purpose: "celebration-background" });
    await prisma.organization.update({ where: { id: organizationId }, data: { hrAccess: { ...hrAccess, CELEBRATION_TEMPLATES: templates, CELEBRATION_TEMPLATES_SAVED: true } } });
    if (previous && previous !== reference) {
      const previousKey = previous.replace(/^s3:\/\/[^/]+\//, "");
      await deleteS3Object(previousKey, organizationId).catch(() => {});
      await removeStorageObject({ organizationId, provider: "s3", storageKey: previousKey }).catch(() => {});
    }
    return presentCelebrationTemplates(organizationId, templates);
  } catch (error) {
    await deleteS3Object(uploaded.key, organizationId).catch(() => {});
    await removeStorageObject({ organizationId, provider: "s3", storageKey: uploaded.key }).catch(() => {});
    throw error;
  }
}

module.exports = { getSettings, updateSettings, uploadLogo, removeLogo, getLogoFile, getExitDocumentTemplates, updateExitDocumentTemplates, uploadExitDocumentAsset, getExitDocumentAsset, removeExitDocumentAsset, getCelebrationTemplates, updateCelebrationTemplates, uploadCelebrationBackground };
