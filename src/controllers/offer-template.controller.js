const service = require("../services/offer-template.service");
const { sendControllerError } = require("../utils/controllerError");

const org = (req) => req.user.organizationId;
const respond = (handler, message) => async (req, res) => {
  try {
    const data = await handler(req);
    return res.json({ success: true, ...(message ? { message } : {}), data });
  } catch (err) {
    return sendControllerError(res, err);
  }
};

module.exports = {
  list: respond((req) => service.list(org(req))),
  create: async (req, res) => {
    try {
      const data = await service.create(org(req), { name: req.body?.name, fromId: req.body?.fromId });
      return res.status(201).json({ success: true, message: "Offer letter template created", data });
    } catch (err) { return sendControllerError(res, err); }
  },
  update: respond((req) => service.update(org(req), req.params.id, req.body), "Offer letter template saved"),
  setDefault: respond((req) => service.setDefault(org(req), req.params.id), "Default offer letter template updated"),
  remove: respond((req) => service.remove(org(req), req.params.id), "Offer letter template deleted"),
  uploadAsset: respond((req) => service.uploadAsset(org(req), req.params.id, req.params.kind, req.file), "Image uploaded"),
  removeAsset: respond((req) => service.removeAsset(org(req), req.params.id, req.params.kind), "Image removed"),
  uploadPdf: respond((req) => service.uploadPdf(org(req), req.params.id, req.params.role, req.file), "PDF uploaded"),
  removePdf: respond((req) => service.removePdf(org(req), req.params.id, req.params.role), "PDF removed"),
  async assetFile(req, res) {
    try {
      const file = await service.getAssetFile(org(req), req.params.id, req.params.kind);
      res.setHeader("Content-Type", file.contentType || "application/octet-stream");
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      return res.status(200).send(file.buffer);
    } catch (err) { return sendControllerError(res, err, { fallbackMessage: "Failed to load the image" }); }
  },
  async preview(req, res) {
    try {
      const pdf = await service.preview(org(req), req.params.id, req.body);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", 'inline; filename="offer-letter-preview.pdf"');
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      return res.status(200).send(pdf);
    } catch (err) { return sendControllerError(res, err, { fallbackMessage: "Could not render the offer letter preview" }); }
  },
};
