const service = require("../services/travel-allowance.service");
const { fail } = require("../utils/response");

class TravelAllowanceController {
  async locations(req, res) { try { return res.json({ success: true, data: await service.locations(req.user.organizationId) }); } catch (error) { return fail(res, error); } }
  async saveLocations(req, res) { try { return res.json({ success: true, data: await service.saveLocations(req.user.organizationId, req.body) }); } catch (error) { return fail(res, error); } }
  async createLocation(req, res) { try { return res.status(201).json({ success: true, data: await service.createLocation(req.user.organizationId, req.body) }); } catch (error) { return fail(res, error); } }
  async updateLocation(req, res) { try { return res.json({ success: true, data: await service.updateLocation(req.user.organizationId, req.params.locationId, req.body) }); } catch (error) { return fail(res, error); } }
  async removeLocation(req, res) { try { return res.json({ success: true, data: await service.removeLocation(req.user.organizationId, req.params.locationId) }); } catch (error) { return fail(res, error); } }
  async preview(req, res) { try { return res.json({ success: true, data: await service.preview(req.user.id, req.user.organizationId, req.query.branchId, req.query.travelDate) }); } catch (error) { return fail(res, error); } }
  async create(req, res) { try { return res.status(201).json({ success: true, data: await service.create(req.user.id, req.user.organizationId, req.body) }); } catch (error) { return fail(res, error); } }
  async complete(req, res) { try { return res.json({ success: true, data: await service.complete(req.user.id, req.user.organizationId, req.params.id) }); } catch (error) { return fail(res, error); } }
  async mine(req, res) { try { return res.json({ success: true, data: await service.mine(req.user.id, req.user.organizationId) }); } catch (error) { return fail(res, error); } }
  async list(req, res) { try { return res.json({ success: true, data: await service.list(req.user.organizationId, req.user.role, req.query.status) }); } catch (error) { return fail(res, error); } }
  async review(req, res) { try { return res.json({ success: true, data: await service.review(req.params.id, req.user.organizationId, req.user.id, req.user.role, req.body) }); } catch (error) { return fail(res, error); } }
}

module.exports = new TravelAllowanceController();
