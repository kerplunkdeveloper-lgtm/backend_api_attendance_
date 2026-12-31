const orgService = require("../services/org.service");
const { sendControllerError } = require("../utils/controllerError");

const pickFile = (req) => req.file || req.files?.logo?.[0] || req.files?.image?.[0] || req.files?.file?.[0] || null;

module.exports = {
  async uploadLogo(req, res) {
    try {
      const data = await orgService.uploadLogo(req.user.organizationId, pickFile(req));
      return res.json({ success: true, message: "Logo updated", data });
    } catch (err) {
      return sendControllerError(res, err);
    }
  },
  async removeLogo(req, res) {
    try {
      const data = await orgService.removeLogo(req.user.organizationId);
      return res.json({ success: true, message: "Logo removed", data });
    } catch (err) {
      return sendControllerError(res, err);
    }
  },
  async getLogoFile(req, res) {
    try {
      const file = await orgService.getLogoFile(req.user.organizationId);
      res.setHeader("Content-Type", file.contentType);
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      return res.status(200).send(file.buffer);
    } catch (err) {
      return sendControllerError(res, err, { fallbackMessage: "Failed to load organization logo" });
    }
  },
  async get(req, res) {
    try {
      const data = await orgService.getSettings(req.user.organizationId);
      return res.json({ success: true, data });
    } catch (err) {
      return sendControllerError(res, err);
    }
  },
  async update(req, res) {
    try {
      const data = await orgService.updateSettings(
        req.user.organizationId,
        req.body,
        req.user,
      );
      return res.json({ success: true, message: "Organization updated", data });
    } catch (err) {
      return sendControllerError(res, err);
    }
  },
  async getExitDocumentTemplates(req, res) {
    try {
      const data = await orgService.getExitDocumentTemplates(req.user.organizationId);
      return res.json({ success: true, data });
    } catch (err) { return sendControllerError(res, err); }
  },
  async updateExitDocumentTemplates(req, res) {
    try {
      const data = await orgService.updateExitDocumentTemplates(req.user.organizationId, req.body);
      return res.json({ success: true, message: "Exit document templates saved", data });
    } catch (err) { return sendControllerError(res, err); }
  },
  async uploadExitDocumentAsset(req, res) {
    try {
      const data = await orgService.uploadExitDocumentAsset(req.user.organizationId, req.params.kind, req.file);
      return res.json({ success: true, message: `${req.params.kind} image uploaded`, data });
    } catch (err) { return sendControllerError(res, err); }
  },
  async getExitDocumentAsset(req, res, kind) {
    try {
      const file = await orgService.getExitDocumentAsset(req.user.organizationId, kind);
      res.setHeader("Content-Type", file.contentType || "application/octet-stream");
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      return res.status(200).send(file.buffer);
    } catch (err) { return sendControllerError(res, err, { fallbackMessage: "Failed to load exit document image" }); }
  },
  async removeExitDocumentAsset(req, res) {
    try {
      const data = await orgService.removeExitDocumentAsset(req.user.organizationId, req.params.kind);
      return res.json({ success: true, message: `${req.params.kind} image removed`, data });
    } catch (err) { return sendControllerError(res, err); }
  },
  async getCelebrationTemplates(req, res) {
    try {
      const data = await orgService.getCelebrationTemplates(req.user.organizationId);
      return res.json({ success: true, data });
    } catch (err) { return sendControllerError(res, err); }
  },
  async updateCelebrationTemplates(req, res) {
    try {
      const data = await orgService.updateCelebrationTemplates(req.user.organizationId, req.body);
      return res.json({ success: true, message: "Celebration templates saved", data });
    } catch (err) { return sendControllerError(res, err); }
  },
  async uploadCelebrationBackground(req, res) {
    try {
      const data = await orgService.uploadCelebrationBackground(req.user.organizationId, req.params.kind, req.file, req.query.orientation);
      return res.json({ success: true, message: "Celebration background uploaded", data });
    } catch (err) { return sendControllerError(res, err); }
  },
};
