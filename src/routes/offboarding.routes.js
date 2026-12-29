const express = require("express");
const offboardingController = require("../controllers/offboarding.controller");
const {
  authenticate,
  authorizeRoles,
} = require("../middleware/auth.middleware");

const router = express.Router();

router.use(authenticate);

// 1. Employee self-service / own exit view
router.get("/my-exit", offboardingController.getMyExit);

// 2. Initiate exit (employee self-resignation OR Admin termination)
router.post("/initiate", offboardingController.initiateExit);

// 3. List exits (Admins, HR & Managers)
router.get(
  "/",
  authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"),
  offboardingController.getExitList,
);

// Notice-period headcount and pending resignations (Admins & HR). Must stay above "/:id".
router.get(
  "/notice-summary",
  authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"),
  offboardingController.getNoticeSummary,
);

// Former employees who were invited back. Must stay above "/:id".
router.get(
  "/rehires",
  authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "HR"),
  offboardingController.getRehires,
);

// 4. Details of an exit. Employees may only read their own — the controller
// checks ownership, since exit records carry settlement figures.
router.get("/:id", offboardingController.getExitDetails);

// Employee withdraws their own resignation while it is under review (ownership checked in the service)
router.post("/:id/withdraw", offboardingController.withdrawExit);

// 5. Resignation review: HR and admins can approve or reject; Managers forward to HR/admin.
router.post(
  "/:id/review",
  authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"),
  offboardingController.reviewResignation,
);

router.put(
  "/:id/details",
  authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "HR"),
  offboardingController.editExitDetails,
);

// 6. Update Department Clearance Item
router.put(
  "/:id/clearances/:clearanceId",
  authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"),
  offboardingController.updateClearanceItem,
);

// 7. Save Exit Interview — the departing employee fills it in, or HR records it
// on their behalf. Ownership is verified in the controller.
router.post("/:id/interview", offboardingController.saveExitInterview);

// 8. Calculate / Update Full & Final (F&F) Settlement
router.post(
  "/:id/calculate-settlement",
  authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"),
  offboardingController.calculateFinalSettlement,
);

// 9. Disburse Settlement and Terminate Employee
router.post(
  "/:id/complete-exit",
  authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "HR"),
  offboardingController.disburseSettlementAndTerminate,
);

// Backward-compatible alias for older clients; completion outcome follows exitType.
router.post(
  "/:id/disburse-and-terminate",
  authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "HR"),
  offboardingController.disburseSettlementAndTerminate,
);

// Rehire a relieved employee: starts a prefilled onboarding invitation.
router.post(
  "/:id/rehire",
  authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "HR"),
  offboardingController.rehire,
);

// 10. Printable Documents Data (F&F Statement, Relieving, Experience, Clearance)
router.get(
  "/:id/documents/:docType",
  offboardingController.getExitDocumentData,
);

module.exports = router;
