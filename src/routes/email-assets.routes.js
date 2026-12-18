const express = require("express");
const { getFileContent } = require("../config/s3");
const { resolveEmailAssetKey, ALLOWED_CONTENT_TYPES } = require("../utils/emailAssets");

const router = express.Router();

/** Public on purpose (mail apps have no session); every link is signed for one stored image. */
router.get("/:folder/:orgId/:file", async (req, res) => {
  const key = resolveEmailAssetKey({ folder: req.params.folder, orgId: req.params.orgId, file: req.params.file, signature: req.query.s });
  if (!key) return res.status(404).end();
  try {
    const file = await getFileContent(key, req.params.orgId);
    const contentType = String(file.contentType || "").split(";")[0].trim().toLowerCase();
    if (!ALLOWED_CONTENT_TYPES.has(contentType)) return res.status(404).end();
    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.setHeader("X-Content-Type-Options", "nosniff");
    // Helmet defaults to same-origin, which would block the image in web mail.
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    return res.status(200).send(file.buffer);
  } catch {
    return res.status(404).end();
  }
});

module.exports = router;
