const service = require("../services/org-chart.service");
const { sendControllerError } = require("../utils/controllerError");

const list = async (req, res) => {
  try {
    return res.json({ success: true, data: await service.list(req.user.organizationId) });
  } catch (error) {
    return sendControllerError(res, error);
  }
};

const create = async (req, res) => {
  try {
    const data = await service.create(req.user.organizationId, req.body || {});
    return res.status(201).json({ success: true, message: "Box added to the chart", data });
  } catch (error) {
    return sendControllerError(res, error);
  }
};

const update = async (req, res) => {
  try {
    const data = await service.update(req.user.organizationId, req.params.id, req.body || {});
    return res.json({ success: true, message: "Chart updated", data });
  } catch (error) {
    return sendControllerError(res, error);
  }
};

const remove = async (req, res) => {
  try {
    await service.remove(req.user.organizationId, req.params.id);
    return res.json({ success: true, message: "Box removed from the chart" });
  } catch (error) {
    return sendControllerError(res, error);
  }
};

module.exports = { list, create, update, remove };
