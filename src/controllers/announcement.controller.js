const announcementService = require("../services/announcement.service");
const { sendControllerError } = require("../utils/controllerError");

const handle = (fn, status = 200) => async (req, res) => {
  try {
    const data = await fn(req);
    return res.status(status).json({ success: true, data });
  } catch (err) {
    return sendControllerError(res, err);
  }
};

const image = async (req, res) => {
  try {
    const file = await announcementService.getImage(req.user.organizationId, req.user, req.params.id);
    res.setHeader("Content-Type", file.contentType);
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    return res.status(200).send(file.buffer);
  } catch (err) {
    return sendControllerError(res, err);
  }
};

module.exports = {
  image,
  list: handle((req) => announcementService.list(req.user.organizationId, req.user)),
  create: handle((req) => announcementService.create(req.user.organizationId, req.user, req.body, req.file), 201),
  update: handle((req) => announcementService.update(req.user.organizationId, req.user, req.params.id, req.body, req.file)),
  remove: handle((req) => announcementService.remove(req.user.organizationId, req.user, req.params.id)),
};
