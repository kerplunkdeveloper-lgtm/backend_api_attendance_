const express = require("express");
const controller = require("../controllers/company-request.controller");
const { authenticate, authorizeRoles } = require("../middleware/auth.middleware");

const { createUploader, handleUploadErrors } = require("../middleware/upload.middleware");

const router = express.Router();
router.use(authenticate);

// Optional reference photo on a new request (field name "referenceImage").
const photoUpload = createUploader({ allowed: ["image/jpeg", "image/png", "image/webp"], maxBytes: 5 * 1024 * 1024 });

const PROCUREMENT = ["SUPER_ADMIN", "COMPANY_ADMIN", "FINANCE_PAYROLL_ADMIN"];
const REVIEWERS = [...PROCUREMENT, "MANAGER", "HR", "DEPARTMENT_MANAGER", "TEAM_LEADER"];

// Static paths first so they are never read as a request id.
router.get("/meta", controller.meta);
router.get("/summary", authorizeRoles(...REVIEWERS), controller.summary);
router.put("/settings/budget", authorizeRoles(...PROCUREMENT), controller.setBudget);

router.get("/", controller.list); // ?scope=mine for the signed-in user's own requests
router.post("/", photoUpload.single("referenceImage"), controller.create);
router.get("/:id/reference-image", controller.referenceImage);
router.get("/:id", controller.get);
router.post("/:id/decision", authorizeRoles(...REVIEWERS), controller.decide);
router.put("/:id/plan", authorizeRoles(...PROCUREMENT), controller.plan);
router.post("/:id/status", authorizeRoles(...PROCUREMENT), controller.advance);
router.post("/:id/cancel", controller.cancel);

router.use(handleUploadErrors);

module.exports = router;
