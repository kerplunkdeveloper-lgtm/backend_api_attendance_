const express = require("express");
const overtimeController = require("../controllers/overtime.controller");
const {
  authenticate,
  authorizeRoles,
} = require("../middleware/auth.middleware");
const { validate, schemas } = require("../middleware/validate.middleware");

const router = express.Router();
router.use(authenticate);

// Employee submits OT request
router.post("/start", overtimeController.startSession);
router.patch("/:id/end", overtimeController.endSession);
router.post("/request", overtimeController.requestOvertime);
router.post(
  "/adjustments",
  authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"),
  overtimeController.createManualAdjustment,
);
router.patch(
  "/adjustments/:id",
  authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"),
  overtimeController.updateManualAdjustment,
);
router.patch(
  "/:id/cancel",
  authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"),
  overtimeController.cancelRequest,
);

// Employee views own OT requests
router.get("/my", overtimeController.getMyRequests);

// Manager/Admin views all OT requests
router.get(
  "/",
  authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"),
  overtimeController.getAllRequests,
);
router.get(
  "/pending",
  authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"),
  (req, res) => {
    req.pendingOnly = true;
    return overtimeController.getAllRequests(req, res);
  },
);

// Manager/Admin approves or rejects
router.patch(
  "/:id/review",
  authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"),
  validate(schemas.reviewRequest),
  overtimeController.reviewRequest,
);
router.patch(
  "/:id/correct",
  authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"),
  validate(schemas.correctOvertimeApproval),
  overtimeController.correctApprovedRequest,
);
router.post(
  "/:id/review",
  authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"),
  validate(schemas.reviewRequest),
  overtimeController.reviewRequest,
);

module.exports = router;
