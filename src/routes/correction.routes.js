const express = require("express");
const correctionController = require("../controllers/correction.controller");
const correctionLogService = require("../services/correction-log.service");
const { fail } = require("../utils/response");
const {
  authenticate,
  authorizeRoles,
} = require("../middleware/auth.middleware");
const { validate, schemas } = require("../middleware/validate.middleware");

const router = express.Router();

router.use(authenticate);

// Employee endpoints
router.post("/", correctionController.create);
router.post("/request", correctionController.create);
router.get("/my", correctionController.getMyRequests);

// Who corrected whose attendance.
router.get("/audit-log", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"), async (req, res) => {
  try {
    return res.json(await correctionLogService.list(req.user.organizationId, req.query));
  } catch (error) {
    return fail(res, error);
  }
});
router.delete("/audit-log/:id", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN"), async (req, res) => {
  try {
    // API keys skip the role check above and must never erase history.
    if (req.authType === "api_key") return res.status(403).json({ success: false, message: "Sign in as a company admin to delete log entries." });
    return res.json(await correctionLogService.remove(req.user.organizationId, req.params.id, { id: req.user.id, role: req.user.role, ip: req.ip }));
  } catch (error) {
    return fail(res, error);
  }
});

// Manager / Admin endpoints
router.get(
  "/",
  authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"),
  correctionController.getAllRequests,
);
router.get(
  "/pending",
  authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"),
  (req, res) => {
    req.pendingOnly = true;
    return correctionController.getAllRequests(req, res);
  },
);

router.put(
  "/:id/review",
  authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"),
  validate(schemas.reviewRequest),
  correctionController.review,
);
router.post(
  "/:id/review",
  authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"),
  validate(schemas.reviewRequest),
  correctionController.review,
);

module.exports = router;
