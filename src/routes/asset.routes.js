const express = require("express");
const assetController = require("../controllers/asset.controller");
const {
  authenticate,
  authorizeRoles,
} = require("../middleware/auth.middleware");

const router = express.Router();

router.use(authenticate);

// Employee registration and organization scoped review workflow.
router.get("/categories", assetController.categories);
router.post("/self", assetController.selfSubmit);
router.get("/my-submissions", assetController.mySubmissions);
router.post("/my-submissions/:id/resubmit", assetController.resubmit);
router.get("/approvals", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"), assetController.approvals);
router.post("/approvals/:approvalId/decision", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"), assetController.decideApproval);
router.get("/settings", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "HR"), assetController.settings);
router.put("/settings", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "HR"), assetController.settings);
router.post("/categories", assetController.createCategory);
router.put("/categories/:id", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "HR"), assetController.updateCategory);

// 1. Employee self-service: View assigned assets & custody history
router.get("/my-assets", assetController.getMyAssets);

// 2. Admin/HR: View assets assigned to a specific employee
router.get(
  "/employee/:employeeId",
  authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"),
  assetController.getEmployeeAssets,
);

// 3. List all assets with search, filters & overview metrics
router.get(
  "/",
  authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"),
  assetController.getAssets,
);

// 4. Create new asset
router.post(
  "/",
  authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "HR"),
  assetController.createAsset,
);

// 5. Bulk import from the standard inventory template
router.post(
  "/bulk",
  authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "HR"),
  assetController.bulkCreateAssets,
);

// 6. Get single asset details with lifecycle logs
router.get("/:id", assetController.getAssetById);

// 6. Update asset
router.put(
  "/:id",
  authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "HR"),
  assetController.updateAsset,
);

// 7. Delete asset
router.delete(
  "/:id",
  authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "HR"),
  assetController.deleteAsset,
);

// 8. Assign asset to employee
router.post(
  "/:id/assign",
  authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"),
  assetController.assignAsset,
);

// 9. Return asset to inventory
router.post(
  "/:id/return",
  authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"),
  assetController.returnAsset,
);

// 10. Transfer asset to another employee
router.post(
  "/:id/transfer",
  authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"),
  assetController.transferAsset,
);

// 11. Log maintenance
router.post(
  "/:id/maintenance",
  authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "HR"),
  assetController.logMaintenance,
);

// 12. Complete maintenance
router.put(
  "/:id/maintenance/:maintenanceId/complete",
  authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "HR"),
  assetController.completeMaintenance,
);

module.exports = router;
