const { PDFDocument } = require("pdf-lib");
const prisma = require("../config/database");
const { uploadBuffer, deleteImage } = require("../config/cloudinary");
const { uploadBuffer: uploadS3Buffer, getFileContent, deleteObject: deleteS3Object } = require("../config/s3");
const { assertRealImage, assertSniffedType } = require("../middleware/upload.middleware");
const { assertStorageAvailable, addStorageObject, removeStorageObject } = require("./storage-quota.service");
const { offerWorkingHours } = require("../utils/offerWorkingHours");
const {
  OFFER_ASSET_FIELDS,
  MAX_TEMPLATES,
  normalizeOfferLetterTemplate,
  normalizeOfferCollection,
  presentOfferLetterTemplate,
  referencedAssets,
  newTemplateId,
  templateId,
  DEFAULT_OFFER_LETTER_TEMPLATE,
} = require("../utils/offerLetterTemplate");

const fail = (message, statusCode) => Object.assign(new Error(message), { statusCode });

async function load(organizationId) {
  const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { hrAccess: true } });
  const hrAccess = org?.hrAccess && typeof org.hrAccess === "object" ? org.hrAccess : {};
  return { hrAccess, collection: normalizeOfferCollection(hrAccess) };
}

/**
 * Saves the collection. The single legacy key always mirrors the default template, because offers
 * are created from it and from older code paths that only know that key.
 */
async function save(organizationId, hrAccess, collection) {
  const fallback = collection.items.find((item) => item.id === collection.defaultId) || collection.items[0];
  await prisma.organization.update({
    where: { id: organizationId },
    data: { hrAccess: { ...hrAccess, OFFER_LETTER_TEMPLATES: collection, OFFER_LETTER_TEMPLATE: fallback.template } },
  });
}

const present = (collection) => ({
  defaultId: collection.defaultId,
  items: collection.items.map((item) => ({
    id: item.id,
    name: item.name,
    isDefault: item.id === collection.defaultId,
    template: presentOfferLetterTemplate(item.template, item.id),
  })),
});

const find = (collection, id) => {
  const item = collection.items.find((entry) => entry.id === templateId(id));
  if (!item) throw fail("Offer letter template not found.", 404);
  return item;
};

// ── Storage cleanup ────────────────────────────────────────────────────────

const cloudinaryPublicId = (reference) => {
  if (!String(reference || "").startsWith("https://res.cloudinary.com/")) return null;
  const match = String(reference).match(/\/upload\/(?:v\d+\/)?(.+?)(?:\.[a-z0-9]+)?(?:\?.*)?$/i);
  return match?.[1] || null;
};

/** Deletes an image or PDF, unless another template still uses it (duplicated templates share files). */
async function cleanupImage(organizationId, reference, stillUsed) {
  if (!reference || stillUsed.has(reference)) return;
  if (reference.startsWith("s3://")) {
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

async function cleanupFile(organizationId, file, stillUsed) {
  if (!file?.key || stillUsed.has(`${file.provider}:${file.key}`)) return;
  if (file.provider === "s3") {
    await deleteS3Object(file.key, organizationId).catch(() => {});
    await removeStorageObject({ organizationId, provider: "s3", storageKey: file.key }).catch(() => {});
  } else if (file.provider === "cloudinary") {
    await deleteImage(file.key, { resource_type: "raw" }).catch(() => {});
    await removeStorageObject({ organizationId, provider: "cloudinary", storageKey: file.key }).catch(() => {});
  }
}

async function cleanupTemplate(organizationId, template, collection) {
  const stillUsed = referencedAssets(collection);
  for (const field of Object.values(OFFER_ASSET_FIELDS)) await cleanupImage(organizationId, template[field], stillUsed);
  await cleanupFile(organizationId, template.pdf, stillUsed);
  await cleanupFile(organizationId, template.letterheadPdf, stillUsed);
}

// ── Templates ──────────────────────────────────────────────────────────────

async function list(organizationId) {
  const { collection } = await load(organizationId);
  return present(collection);
}

async function create(organizationId, { name, fromId } = {}) {
  const { hrAccess, collection } = await load(organizationId);
  if (collection.items.length >= MAX_TEMPLATES) throw fail(`You can keep up to ${MAX_TEMPLATES} offer letter templates.`, 400);
  const source = fromId ? find(collection, fromId) : null;
  const id = newTemplateId();
  const template = source ? { ...source.template, version: 1 } : normalizeOfferLetterTemplate({});
  collection.items.push({ id, name: String(name || (source ? `${source.name} (copy)` : "New offer letter")).trim().slice(0, 80) || "New offer letter", template: normalizeOfferLetterTemplate(template) });
  await save(organizationId, hrAccess, collection);
  return { id, ...present(collection) };
}

/** Image and PDF references are changed only by the upload and remove endpoints, never by the editor. */
const withStoredFiles = (incoming, stored) => {
  const merged = { ...incoming };
  for (const field of Object.values(OFFER_ASSET_FIELDS)) merged[field] = stored[field];
  merged.pdf = stored.pdf;
  merged.letterheadPdf = stored.letterheadPdf;
  return merged;
};

async function update(organizationId, id, payload = {}) {
  const { hrAccess, collection } = await load(organizationId);
  const item = find(collection, id);
  if (typeof payload.name === "string" && payload.name.trim()) item.name = payload.name.trim().slice(0, 80);
  if (payload.template && typeof payload.template === "object") {
    item.template = normalizeOfferLetterTemplate({ ...withStoredFiles(payload.template, item.template), version: item.template.version + 1 });
  }
  await save(organizationId, hrAccess, collection);
  return present(collection);
}

async function setDefault(organizationId, id) {
  const { hrAccess, collection } = await load(organizationId);
  find(collection, id);
  collection.defaultId = templateId(id);
  await save(organizationId, hrAccess, collection);
  return present(collection);
}

async function remove(organizationId, id) {
  const { hrAccess, collection } = await load(organizationId);
  const item = find(collection, id);
  if (collection.items.length <= 1) throw fail("Keep at least one offer letter template.", 400);
  if (collection.defaultId === item.id) throw fail("Choose another template as the default before deleting this one.", 400);
  collection.items = collection.items.filter((entry) => entry.id !== item.id);
  await save(organizationId, hrAccess, collection);
  await cleanupTemplate(organizationId, item.template, collection);
  return present(collection);
}

// ── Images ─────────────────────────────────────────────────────────────────

const assetField = (kind) => {
  if (Object.prototype.hasOwnProperty.call(OFFER_ASSET_FIELDS, kind)) return OFFER_ASSET_FIELDS[kind];
  throw fail("Image type must be header, footer, background, signature, or stamp.", 400);
};

async function uploadAsset(organizationId, id, kind, file) {
  const field = assetField(kind);
  if (!file?.buffer) throw fail("Choose an image to upload.", 400);
  // The PDF engine embeds PNG and JPEG only.
  if (!["image/png", "image/jpeg"].includes(file.mimetype)) throw fail("Offer letter images must be PNG or JPG.", 415);
  assertRealImage(file);
  await assertStorageAvailable(organizationId, file.buffer.length);
  const { hrAccess, collection } = await load(organizationId);
  const item = find(collection, id);
  const useS3 = String(process.env.STORAGE_PROVIDER || "").toLowerCase() === "s3";
  let reference;
  let provider;
  let storageKey;
  let bytes;
  if (useS3) {
    const uploaded = await uploadS3Buffer(file.buffer, { organizationId, folder: "branding", contentType: file.mimetype });
    provider = "s3"; storageKey = uploaded.key; reference = `s3://${uploaded.bucket}/${uploaded.key}`; bytes = uploaded.bytes;
  } else {
    let uploaded;
    try {
      uploaded = await uploadBuffer(file.buffer, { folder: `workpulse/${organizationId}/offer-letters`, resource_type: "image" });
    } catch (cause) {
      throw fail(cause?.statusCode === 503 ? "Image storage is not configured on the server." : "Image upload failed. Please try again.", cause?.statusCode === 503 ? 503 : 502);
    }
    provider = "cloudinary"; storageKey = uploaded.public_id; reference = uploaded.secure_url || uploaded.url; bytes = uploaded.bytes;
  }
  const previous = item.template[field];
  item.template = normalizeOfferLetterTemplate({ ...item.template, [field]: reference, version: item.template.version + 1 });
  try {
    await addStorageObject({ organizationId, provider, storageKey, bytes: bytes || file.buffer.length, mimeType: file.mimetype, purpose: `offer-letter-${kind}` });
    await save(organizationId, hrAccess, collection);
  } catch (error) {
    await removeStorageObject({ organizationId, provider, storageKey }).catch(() => {});
    if (provider === "s3") await deleteS3Object(storageKey, organizationId).catch(() => {});
    else await deleteImage(storageKey, { resource_type: "image" }).catch(() => {});
    throw error;
  }
  if (previous && previous !== reference) await cleanupImage(organizationId, previous, referencedAssets(collection));
  return { ...present(collection), template: presentOfferLetterTemplate(item.template, item.id) };
}

async function removeAsset(organizationId, id, kind) {
  const field = assetField(kind);
  const { hrAccess, collection } = await load(organizationId);
  const item = find(collection, id);
  const previous = item.template[field];
  item.template = normalizeOfferLetterTemplate({ ...item.template, [field]: "", version: item.template.version + 1 });
  await save(organizationId, hrAccess, collection);
  await cleanupImage(organizationId, previous, referencedAssets(collection));
  return { ...present(collection), template: presentOfferLetterTemplate(item.template, item.id) };
}

async function getAssetFile(organizationId, id, kind) {
  const field = assetField(kind);
  const { collection } = await load(organizationId);
  const reference = find(collection, id).template[field];
  const match = String(reference).match(/^s3:\/\/[^/]+\/(.+)$/);
  if (!match) throw fail("Image not found.", 404);
  return getFileContent(match[1], organizationId);
}

// ── PDF files ──────────────────────────────────────────────────────────────

const PDF_FIELDS = { form: "pdf", letterhead: "letterheadPdf" };

async function uploadPdf(organizationId, id, role, file) {
  const field = PDF_FIELDS[role];
  if (!field) throw fail("PDF role must be form or letterhead.", 400);
  if (!file?.buffer || !["application/pdf", "application/x-pdf"].includes(String(file.mimetype || "").toLowerCase())) throw fail("Upload a PDF file.", 415);
  assertSniffedType(file);
  let pages;
  try {
    pages = (await PDFDocument.load(file.buffer, { ignoreEncryption: true })).getPageCount();
  } catch {
    throw fail("This PDF could not be read. Export it again from your PDF editor and retry.", 422);
  }
  if (pages < 1) throw fail("This PDF has no pages.", 422);
  await assertStorageAvailable(organizationId, file.buffer.length);
  const { hrAccess, collection } = await load(organizationId);
  const item = find(collection, id);
  let stored;
  if (String(process.env.STORAGE_PROVIDER || "").toLowerCase() === "s3") {
    const uploaded = await uploadS3Buffer(file.buffer, { organizationId, folder: "onboarding", contentType: "application/pdf" });
    stored = { provider: "s3", key: uploaded.key, fileName: file.originalname || "offer-letter.pdf", bytes: uploaded.bytes };
  } else {
    const uploaded = await uploadBuffer(file.buffer, { folder: `workpulse/${organizationId}/onboarding`, resource_type: "raw", type: "upload", format: "pdf" });
    stored = { provider: "cloudinary", key: uploaded.public_id, url: uploaded.secure_url || uploaded.url, fileName: file.originalname || "offer-letter.pdf", bytes: uploaded.bytes || file.buffer.length };
  }
  await addStorageObject({ organizationId, provider: stored.provider, storageKey: stored.key, bytes: stored.bytes, mimeType: "application/pdf", purpose: "onboarding" });
  const previous = item.template[field];
  item.template = normalizeOfferLetterTemplate({ ...item.template, [field]: stored, version: item.template.version + 1 });
  await save(organizationId, hrAccess, collection);
  await cleanupFile(organizationId, previous, referencedAssets(collection));
  return { ...present(collection), template: presentOfferLetterTemplate(item.template, item.id), pages };
}

async function removePdf(organizationId, id, role) {
  const field = PDF_FIELDS[role];
  if (!field) throw fail("PDF role must be form or letterhead.", 400);
  const { hrAccess, collection } = await load(organizationId);
  const item = find(collection, id);
  const previous = item.template[field];
  item.template = normalizeOfferLetterTemplate({ ...item.template, [field]: null, ...(field === "pdf" ? { pdfFields: {} } : {}), version: item.template.version + 1 });
  await save(organizationId, hrAccess, collection);
  await cleanupFile(organizationId, previous, referencedAssets(collection));
  return { ...present(collection), template: presentOfferLetterTemplate(item.template, item.id) };
}

// ── Preview ────────────────────────────────────────────────────────────────

/** Renders a sample offer from an unsaved draft. Images and PDFs always come from storage, never the request. */
async function preview(organizationId, id, draft = {}) {
  const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { name: true, address: true, logoUrl: true, hrAccess: true } });
  const collection = normalizeOfferCollection(org?.hrAccess);
  const stored = find(collection, id).template;
  const incoming = draft && typeof draft === "object" ? draft : {};
  const template = normalizeOfferLetterTemplate(withStoredFiles({ ...incoming, pdfFields: incoming.pdfFields !== undefined ? incoming.pdfFields : stored.pdfFields }, stored));
  const { generateOfferLetterPdf } = require("./offer-letter-pdf.service");
  const issued = new Date();
  const joining = new Date(issued.getTime() + 21 * 24 * 60 * 60 * 1000);
  const offer = {
    organizationId,
    referenceNo: "WP-OFF-PREVIEW",
    issuedDate: issued.toISOString().split("T")[0],
    candidateName: "Priya Raman",
    employeeCode: "EMP-1042",
    email: "priya.raman@example.com",
    phone: "+91 98765 43210",
    currentAddress: "12, Lake View Road, Chennai",
    designation: "Senior Product Designer",
    department: "Design",
    branch: "Chennai",
    expectedJoinDate: joining.toISOString().split("T")[0],
    organizationName: org?.name || "Your Company",
    companyAddress: org?.address || "Company address not configured",
    compensation: { ctcAnnual: 960000, grossMonthly: 80000, basicMonthly: 40000, hraMonthly: 24000, specialAllowanceMonthly: 16000 },
    terms: { probationMonths: 3, noticePeriodDays: 30, workingHours: await offerWorkingHours(organizationId) },
    template,
  };
  return generateOfferLetterPdf({ offer, companyName: org?.name, companyLogoUrl: org?.logoUrl });
}

module.exports = { list, create, update, setDefault, remove, uploadAsset, removeAsset, getAssetFile, uploadPdf, removePdf, preview, DEFAULT_OFFER_LETTER_TEMPLATE };
