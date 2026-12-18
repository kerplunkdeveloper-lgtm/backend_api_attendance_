/**
 * Images inside emails cannot use the signed-in API: a mail app has no session and many
 * clients load pictures through their own proxy. Company logos and profile photos live in
 * private S3, so emails link to a public, signature-protected route instead. The link only
 * works for the exact stored file it was signed for, so no other file can be reached by
 * editing the URL.
 */
const crypto = require("crypto");

const KEY_PATTERN = /^organizations\/([^/]+)\/(branding|avatars)\/([0-9a-f-]{36})$/i;
const PUBLIC_PATH = "/api/public/email-assets";
const ALLOWED_CONTENT_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

const secret = () => process.env.EMAIL_ASSET_SECRET || process.env.JWT_SECRET || "";
const publicBase = () => String(process.env.BACKEND_PUBLIC_URL || process.env.BACKEND_URL || "").trim().replace(/\/+$/, "");
const sign = (key) => crypto.createHmac("sha256", secret()).update(`email-asset:${key}`).digest("hex").slice(0, 32);

/** A link that is safe to publish and that a mail client can fetch; null for localhost or private hosts. */
const isPublicHttpsUrl = (value) => {
  const raw = String(value || "").trim();
  if (!/^https:\/\/[^\s"'<>]+$/i.test(raw)) return false;
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return !(host === "localhost" || host.endsWith(".local") || /^(127\.|10\.|192\.168\.|169\.254\.)/.test(host) || host === "0.0.0.0");
  } catch {
    return false;
  }
};

const emailAssetUrl = (storageKey) => {
  const match = KEY_PATTERN.exec(String(storageKey || ""));
  const base = publicBase();
  if (!match || !secret() || !isPublicHttpsUrl(base)) return null;
  return `${base}${PUBLIC_PATH}/${match[2].toLowerCase()}/${match[1]}/${match[3]}.png?s=${sign(storageKey)}`;
};

/** The company logo as an email-safe public link, or null when there is none. */
const emailLogoUrl = (organization) => {
  if (!organization) return null;
  if (organization.logoStorageKey) {
    const signed = emailAssetUrl(organization.logoStorageKey);
    if (signed) return signed;
  }
  return isPublicHttpsUrl(organization.logoUrl) ? String(organization.logoUrl).trim() : null;
};

/** A person's profile photo as an email-safe public link, or null. */
const emailAvatarUrl = (person) => {
  if (!person) return null;
  const key = person.avatarStorageKey || person.user?.avatarStorageKey;
  if (key) {
    const signed = emailAssetUrl(key);
    if (signed) return signed;
  }
  const direct = person.avatarUrl || person.user?.avatarUrl;
  return isPublicHttpsUrl(direct) ? String(direct).trim() : null;
};

/** Returns the storage key a request is allowed to read, or null when the link is not valid. */
const resolveEmailAssetKey = ({ folder, orgId, file, signature }) => {
  if (!secret()) return null;
  const uuid = String(file || "").replace(/\.(png|jpe?g|webp|gif)$/i, "");
  const key = `organizations/${encodeURIComponent(String(orgId || ""))}/${String(folder || "").toLowerCase()}/${uuid}`;
  if (!KEY_PATTERN.test(key)) return null;
  const expected = Buffer.from(sign(key));
  const given = Buffer.from(String(signature || ""));
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
  return key;
};

module.exports = { emailAssetUrl, emailLogoUrl, emailAvatarUrl, resolveEmailAssetKey, isPublicHttpsUrl, ALLOWED_CONTENT_TYPES, PUBLIC_PATH };
