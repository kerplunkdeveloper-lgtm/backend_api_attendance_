const express = require("express");
const orgController = require("../controllers/org.controller");
const {
  authenticate,
  authorizeRoles,
} = require("../middleware/auth.middleware");
const { imageUploader, documentUploader, handleUploadErrors } = require("../middleware/upload.middleware");

const logoFields = imageUploader().fields([
  { name: "logo", maxCount: 1 },
  { name: "image", maxCount: 1 },
  { name: "file", maxCount: 1 },
]);

const router = express.Router();
router.use(authenticate);
router.get("/", orgController.get);
router.get("/logo-file", orgController.getLogoFile);
router.get("/exit-document-assets/signature-file", (req, res, next) => orgController.getExitDocumentAsset(req, res, "signature"));
router.get("/exit-document-assets/stamp-file", (req, res, next) => orgController.getExitDocumentAsset(req, res, "stamp"));
router.get("/exit-document-assets/background-file", (req, res, next) => orgController.getExitDocumentAsset(req, res, "background"));
router.get("/exit-document-templates", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"), orgController.getExitDocumentTemplates);
router.put("/exit-document-templates", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"), orgController.updateExitDocumentTemplates);
router.post("/exit-document-assets/:kind", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"), imageUploader(1).single("file"), handleUploadErrors, orgController.uploadExitDocumentAsset);
router.delete("/exit-document-assets/:kind", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"), orgController.removeExitDocumentAsset);
router.get("/offer-letter-template", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "HR"), orgController.getOfferLetterTemplate);
router.put("/offer-letter-template", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "HR"), orgController.updateOfferLetterTemplate);
router.post("/offer-letter-template/upload", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "HR"), documentUploader().single("file"), handleUploadErrors, orgController.uploadOfferLetterTemplate);
router.put(
  "/",
  authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"),
  orgController.update,
);
router.post("/logo", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN"), logoFields, handleUploadErrors, orgController.uploadLogo);
router.delete("/logo", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN"), orgController.removeLogo);
module.exports = router;
