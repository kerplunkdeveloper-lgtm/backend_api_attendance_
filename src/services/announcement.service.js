const prisma = require("../config/database");
const { WORKING_STATUSES } = require("../utils/employeeStatus");
const fcmService = require("./firebase-messaging.service");
const { DISMISSED_AUTHOR, isGeneratedCelebration } = require("../utils/celebrationPosts");
const { uploadBuffer, deleteImage, parseDeliveryUrl } = require("../config/cloudinary");
const { uploadBuffer: uploadS3Buffer, getFileContent, deleteObject: deleteS3Object } = require("../config/s3");
const { assertRealImage } = require("../middleware/upload.middleware");
const social = require("./announcement-social.service");
const { assertStorageAvailable, addStorageObject, removeStorageObject } = require("./storage-quota.service");

const MANAGE_ROLES = ["SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"];
const ADMIN_ROLES = ["SUPER_ADMIN", "COMPANY_ADMIN"];
const MAX_TITLE = 120;
const MAX_BODY = 2000;
const MAX_NOTIFY = 2000;

const fail = (message, statusCode = 400) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  throw error;
};

const isTrue = (value) => value === true || value === "true";

const canManage = (role) => MANAGE_ROLES.includes(role);

/** Title and message are both optional: an image alone is a valid post. */
const cleanText = (label, value, max) => {
  const text = String(value ?? "").trim();
  if (text.length > max) fail(`${label} must be ${max} characters or fewer.`);
  return text;
};

/** undefined = leave unchanged, null/"" = never expires, otherwise a future date. */
const parseExpiry = (value) => {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) fail("Enter a valid expiry date.");
  if (date.getTime() <= Date.now()) fail("The expiry date must be in the future.");
  return date;
};

const requireContent = (title, body, hasImage) => {
  if (!title && !body && !hasImage) fail("Add an image, a title or a message.");
};

const s3KeyOf = (reference) => String(reference || "").match(/^s3:\/\/[^/]+\/(.+)$/)?.[1] || null;

// Private S3 images are served through the API, so the bucket reference never reaches the browser.
const withState = (row, now = new Date()) => ({
  ...row,
  imageUrl: s3KeyOf(row.imageUrl) ? `/api/announcements/${row.id}/image` : row.imageUrl || null,
  isExpired: Boolean(row.expiresAt && new Date(row.expiresAt) <= now),
});

/** Everyone sees live posts; HR and admins also see expired ones so they can renew or remove them. */
async function list(organizationId, user) {
  const now = new Date();
  const where = { organizationId };
  if (!canManage(user.role)) where.OR = [{ expiresAt: null }, { expiresAt: { gt: now } }];
  const rows = await prisma.announcement.findMany({
    where,
    orderBy: [{ pinned: "desc" }, { createdAt: "desc" }],
    take: 50,
  });
  const visible = rows.filter((row) => row.createdByUserId !== DISMISSED_AUTHOR).map((row) => withState(row, now));
  return social.attach(organizationId, user, visible);
}

async function storeImage(organizationId, file) {
  assertRealImage(file);
  await assertStorageAvailable(organizationId, file.buffer.length);
  const useS3 = String(process.env.STORAGE_PROVIDER || "").toLowerCase() === "s3";
  let stored;
  try {
    if (useS3) {
      const result = await uploadS3Buffer(file.buffer, { organizationId, folder: "uploads", contentType: file.mimetype });
      stored = { provider: "s3", storageKey: result.key, reference: `s3://${result.bucket}/${result.key}`, bytes: result.bytes };
    } else {
      const result = await uploadBuffer(file.buffer, { folder: `workpulse/${organizationId}/announcements`, resource_type: "image" });
      stored = { provider: "cloudinary", storageKey: result.public_id, reference: result.secure_url || result.url, bytes: result.bytes };
    }
  } catch (cause) {
    console.warn("[Announcement] Image upload failed:", cause.message);
    fail("Image upload failed. Please try again.", cause.statusCode === 503 ? 503 : 502);
  }
  await addStorageObject({ organizationId, provider: stored.provider, storageKey: stored.storageKey, bytes: stored.bytes || file.buffer.length, mimeType: file.mimetype, purpose: "announcement" });
  return stored.reference;
}

/** Best effort: a storage outage must not block deleting the post. */
async function discardImage(organizationId, reference) {
  if (!reference) return;
  try {
    const key = s3KeyOf(reference);
    const storageKey = key || parseDeliveryUrl(reference)?.publicId;
    if (!storageKey) return;
    if (key) await deleteS3Object(key, organizationId);
    else await deleteImage(storageKey, { resource_type: "image" });
    await removeStorageObject({ organizationId, provider: key ? "s3" : "cloudinary", storageKey });
  } catch (error) {
    console.warn("[Announcement] Image cleanup failed:", error.message);
  }
}

/** Bytes of a private image. Employees cannot open the image of an expired post. */
async function getImage(organizationId, user, id) {
  const row = await prisma.announcement.findFirst({ where: { id, organizationId } });
  const key = s3KeyOf(row?.imageUrl);
  if (!key || (!canManage(user.role) && withState(row).isExpired)) fail("Image not found.", 404);
  return getFileContent(key, organizationId);
}

async function notifyEveryone(organizationId, authorUserId, title) {
  try {
    const users = await prisma.user.findMany({
      where: {
        organizationId,
        isActive: true,
        id: { not: authorUserId },
        employee: { is: { status: { in: WORKING_STATUSES } } },
      },
      select: { id: true },
      take: MAX_NOTIFY,
    });
    if (!users.length) return 0;
    const result = await prisma.notification.createMany({
      data: users.map((u) => ({
        organizationId,
        userId: u.id,
        title: "New announcement",
        message: title,
        type: "ANNOUNCEMENT",
      })),
    });
    void fcmService.sendToUsers(users.map((u) => ({ userId: u.id, title: "New announcement", message: title, type: "ANNOUNCEMENT" })));
    return result.count;
  } catch (error) {
    // The post itself is what matters; a failed fan-out must not undo it.
    console.warn("[Announcement] Notification fan-out failed:", error.message);
    return 0;
  }
}

/**
 * Publish the system announcement created after an employee joins.
 * The post is visible to every employee for exactly 24 hours. Notification
 * delivery is best-effort so a push/provider outage never rolls back hiring.
 */
async function createNewJoiner(organizationId, employeeOrEmployees, authorUserId = null) {
  const employees = Array.isArray(employeeOrEmployees) ? employeeOrEmployees : [employeeOrEmployees];
  const validEmployees = employees.filter(Boolean);
  if (!validEmployees.length) return null;

  const names = validEmployees
    .map((employee) => `${employee.firstName || ""} ${employee.lastName || ""}`.trim())
    .filter(Boolean);
  if (!names.length) return null;

  const title = names.length === 1 ? `Welcome ${names[0]} to the team!` : "New team members have joined!";
  const body = names.length === 1
    ? `Please welcome ${names[0]}${validEmployees[0].designation ? ` (${validEmployees[0].designation})` : ""} to the team.`
    : `Please welcome our new team members: ${names.join(", ")}.`;

  try {
    const created = await prisma.announcement.create({
      data: {
        organizationId,
        title,
        body,
        pinned: false,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        createdByUserId: null,
      },
    });
    const notified = await notifyEveryone(organizationId, authorUserId, title);
    return { ...withState(created), notified };
  } catch (error) {
    console.warn("[Announcement] New joiner announcement failed:", error.message);
    return null;
  }
}

async function create(organizationId, user, payload = {}, file = null) {
  if (!canManage(user.role)) fail("Only HR or an admin can post announcements.", 403);
  const title = cleanText("Title", payload.title, MAX_TITLE);
  const body = cleanText("Message", payload.body, MAX_BODY);
  const expiresAt = parseExpiry(payload.expiresAt);
  requireContent(title, body, Boolean(file));

  const imageUrl = file ? await storeImage(organizationId, file) : null;

  let created;
  try {
    created = await prisma.announcement.create({
      data: {
        organizationId,
        title,
        body,
        ...(imageUrl ? { imageUrl } : {}),
        pinned: isTrue(payload.pinned),
        expiresAt: expiresAt ?? null,
        createdByUserId: user.id,
      },
    });
  } catch (error) {
    await discardImage(organizationId, imageUrl);
    throw error;
  }
  // Multipart form fields arrive as strings.
  const summary = title || body.slice(0, MAX_TITLE) || "A new image was posted.";
  const notified = String(payload.notify) === "false" ? 0 : await notifyEveryone(organizationId, user.id, summary);
  return { ...withState(created), notified };
}

async function findEditable(organizationId, user, id) {
  if (!canManage(user.role)) fail("Only HR or an admin can change announcements.", 403);
  const existing = await prisma.announcement.findFirst({ where: { id, organizationId } });
  if (!existing) fail("Announcement not found.", 404);
  // HR can manage their own posts; changing someone else's needs an admin.
  if (!ADMIN_ROLES.includes(user.role) && existing.createdByUserId !== user.id) {
    fail("You can only change announcements you posted.", 403);
  }
  return existing;
}

async function update(organizationId, user, id, payload = {}, file = null) {
  const existing = await findEditable(organizationId, user, id);
  const expiresAt = parseExpiry(payload.expiresAt);
  const title = payload.title !== undefined ? cleanText("Title", payload.title, MAX_TITLE) : undefined;
  const body = payload.body !== undefined ? cleanText("Message", payload.body, MAX_BODY) : undefined;
  const removeImage = isTrue(payload.removeImage);
  requireContent(title ?? existing.title, body ?? existing.body, Boolean(file || (existing.imageUrl && !removeImage)));

  const imageUrl = file ? await storeImage(organizationId, file) : removeImage ? null : undefined;
  let updated;
  try {
    updated = await prisma.announcement.update({
      where: { id },
      data: {
        ...(title !== undefined ? { title } : {}),
        ...(body !== undefined ? { body } : {}),
        ...(imageUrl !== undefined ? { imageUrl } : {}),
        ...(payload.pinned !== undefined ? { pinned: isTrue(payload.pinned) } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      },
    });
  } catch (error) {
    await discardImage(organizationId, imageUrl);
    throw error;
  }
  if (imageUrl !== undefined) await discardImage(organizationId, existing.imageUrl);
  return withState(updated);
}

async function remove(organizationId, user, id) {
  const existing = await findEditable(organizationId, user, id);
  // Today's birthday/anniversary is hidden rather than deleted, so it is not generated again.
  if (isGeneratedCelebration(existing) && existing.expiresAt > new Date()) {
    await prisma.announcement.update({ where: { id }, data: { createdByUserId: DISMISSED_AUTHOR } });
  } else {
    await prisma.announcement.delete({ where: { id } });
    await discardImage(organizationId, existing.imageUrl);
  }
  return { success: true };
}

module.exports = { list, create, update, remove, getImage, createNewJoiner, canManage };
