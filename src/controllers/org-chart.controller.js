const service = require("../services/org-chart.service");
const lifecycle = require("../services/org-chart-lifecycle.service");
const { sendControllerError } = require("../utils/controllerError");

const run = (fn, status = 200, message) => async (req, res) => {
  try {
    const data = await fn(req);
    return res.status(status).json({ success: true, ...(message ? { message } : {}), ...(data !== undefined ? { data } : {}) });
  } catch (error) {
    return sendControllerError(res, error);
  }
};

module.exports = {
  list: run((req) => service.list(req.user.organizationId)),
  create: run((req) => service.create(req.user.organizationId, req.body || {}, req.user), 201, "Box added to the chart"),
  update: run((req) => service.update(req.user.organizationId, req.params.id, req.body || {}, req.user), 200, "Chart updated"),
  remove: run((req) => service.remove(req.user.organizationId, req.params.id, req.user), 200, "Box removed from the chart"),
  updateMember: run((req) => service.updateMemberLabel(req.user.organizationId, req.params.memberId, req.body || {}, req.user), 200, "Title updated"),
  history: run((req) => lifecycle.listHistory(req.user.organizationId, { nodeId: req.query.nodeId, employeeId: req.query.employeeId, limit: req.query.limit })),
  autoArrange: run((req) => require("../services/org-chart-department.service").place(req.user.organizationId, { performedById: req.user.id }), 200, "Chart arranged by department"),
  transfer: run((req) => lifecycle.transferResponsibilities(req.user.organizationId, req.user, req.body || {}), 200, "Reporting responsibilities updated"),
};
