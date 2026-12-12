const loanService = require("../services/loan.service");
const { sendControllerError } = require("../utils/controllerError");

module.exports = {
  async apply(req, res) {
    try {
      const data = await loanService.apply(
        req.user.organizationId,
        req.user,
        req.body,
      );
      return res.status(201).json({ success: true, data });
    } catch (err) {
      return sendControllerError(res, err);
    }
  },
  async list(req, res) {
    try {
      // Without page/limit this stays the plain array that the approvals inbox and payroll expect.
      if (req.query.page === undefined && req.query.limit === undefined) {
        const data = await loanService.list(req.user.organizationId, req.user);
        return res.json({ success: true, data });
      }
      const result = await loanService.listPaged(req.user.organizationId, req.user, req.query);
      return res.json({ success: true, data: result.records, ...result });
    } catch (err) {
      return sendControllerError(res, err);
    }
  },
  async overview(req, res) {
    try {
      const data = await loanService.overview(req.user.organizationId, req.user, req.query);
      return res.json({ success: true, data });
    } catch (err) {
      return sendControllerError(res, err);
    }
  },
  async employees(req, res) {
    try {
      const result = await loanService.employeeReport(req.user.organizationId, req.user, req.query);
      return res.json({ success: true, data: result.records, ...result });
    } catch (err) {
      return sendControllerError(res, err);
    }
  },
  async employeeHistory(req, res) {
    try {
      const data = await loanService.employeeHistory(req.user.organizationId, req.user, req.params.employeeId);
      return res.json({ success: true, data });
    } catch (err) {
      return sendControllerError(res, err);
    }
  },
  async review(req, res) {
    try {
      const data = await loanService.review(
        req.user.organizationId,
        req.params.id,
        req.body,
        req.user.id,
        req.user.role,
      );
      return res.json({ success: true, data });
    } catch (err) {
      return sendControllerError(res, err);
    }
  },
};
