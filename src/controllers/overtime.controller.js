const overtimeService = require("../services/overtime.service");
const { paginated, fail } = require("../utils/response");

class OvertimeController {
  async startSession(req, res) {
    try {
      const result = await overtimeService.startOvertimeSession(
        req.user.organizationId,
        req.user.id,
        req.body?.reason,
      );
      return res.status(201).json(result);
    } catch (error) { return fail(res, error); }
  }

  async endSession(req, res) {
    try {
      const result = await overtimeService.endOvertimeSession(
        req.user.organizationId,
        req.user.id,
        req.params.id,
        req.body?.reason,
      );
      return res.status(200).json(result);
    } catch (error) { return fail(res, error); }
  }

  async requestOvertime(req, res) {
    try {
      const result = await overtimeService.requestOvertime(
        req.user.organizationId,
        req.user.id,
        req.body,
      );
      return res.status(201).json(result);
    } catch (error) { return fail(res, error); }
  }

  async createManualAdjustment(req, res) {
    try {
      const result = await overtimeService.createManualAdjustment(
        req.user.organizationId,
        req.user.id,
        { ...req.body, reviewerRole: req.user.role },
      );
      return res.status(201).json(result);
    } catch (error) { return fail(res, error); }
  }

  async updateManualAdjustment(req, res) {
    try {
      const result = await overtimeService.updateManualAdjustment(
        req.user.organizationId,
        req.user.id,
        req.params.id,
        { ...req.body, reviewerRole: req.user.role },
      );
      return res.status(200).json(result);
    } catch (error) { return fail(res, error); }
  }

  async cancelRequest(req, res) {
    try {
      const result = await overtimeService.cancelOvertimeRequest(
        req.user.organizationId,
        req.params.id,
        req.user.id,
        { ...req.body, reviewerRole: req.user.role },
      );
      return res.status(200).json(result);
    } catch (error) { return fail(res, error); }
  }

  async getMyRequests(req, res) {
    try {
      const result = await overtimeService.getMyOvertimeRequests(
        req.user.id,
        req.user.organizationId,
      );
      return res
        .status(200)
        .json({ success: true, data: result, requests: result });
    } catch (error) {
      return fail(res, error);
    }
  }

  async getAllRequests(req, res) {
    try {
      const result = await overtimeService.getOvertimeRequests(
        req.user.organizationId,
        req.pendingOnly ? { ...req.query, status: "PENDING" } : req.query,
        req.user.role,
      );
      // `overtimeRequests` is the key the approvals inbox reads.
      return paginated(res, result, { overtimeRequests: result.records ?? [] });
    } catch (error) {
      return fail(res, error);
    }
  }

  async reviewRequest(req, res) {
    try {
      const result = await overtimeService.reviewOvertimeRequest(
        req.user.organizationId,
        req.params.id,
        req.user.id,
        { ...req.body, reviewerRole: req.user.role },
      );
      return res.status(200).json(result);
    } catch (error) { return fail(res, error); }
  }

  async correctApprovedRequest(req, res) {
    try {
      const result = await overtimeService.correctApprovedOvertimeRequest(
        req.user.organizationId,
        req.params.id,
        req.user.id,
        { ...req.body, reviewerRole: req.user.role },
      );
      return res.status(200).json(result);
    } catch (error) { return fail(res, error); }
  }
}

module.exports = new OvertimeController();
