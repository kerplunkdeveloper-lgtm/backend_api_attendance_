const express = require("express");
const orgController = require("../controllers/org.controller");
const offerTemplateController = require("../controllers/offer-template.controller");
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
router.get("/exit-document-assets/header-file", (req, res, next) => orgController.getExitDocumentAsset(req, res, "header"));
router.get("/exit-document-assets/footer-file", (req, res, next) => orgController.getExitDocumentAsset(req, res, "footer"));
router.get("/exit-document-templates", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"), orgController.getExitDocumentTemplates);
router.put("/exit-document-templates", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"), orgController.updateExitDocumentTemplates);
router.post("/exit-document-assets/:kind", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"), imageUploader(5).single("file"), handleUploadErrors, orgController.uploadExitDocumentAsset);
router.delete("/exit-document-assets/:kind", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"), orgController.removeExitDocumentAsset);
router.get("/celebration-templates", orgController.getCelebrationTemplates);
router.put("/celebration-templates", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"), orgController.updateCelebrationTemplates);
router.post("/celebration-assets/:kind", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"), imageUploader(2).single("file"), handleUploadErrors, orgController.uploadCelebrationBackground);
// Offer letter templates (several per company; one is the default for new offers)
router.get("/offer-letter-templates", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "HR"), offerTemplateController.list);
router.post("/offer-letter-templates", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "HR"), offerTemplateController.create);
router.put("/offer-letter-templates/:id", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "HR"), offerTemplateController.update);
router.delete("/offer-letter-templates/:id", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "HR"), offerTemplateController.remove);
router.post("/offer-letter-templates/:id/default", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "HR"), offerTemplateController.setDefault);
router.post("/offer-letter-templates/:id/preview", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "HR"), offerTemplateController.preview);
router.get("/offer-letter-templates/:id/assets/:kind/file", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "HR"), offerTemplateController.assetFile);
router.post("/offer-letter-templates/:id/assets/:kind", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "HR"), imageUploader(5).single("file"), handleUploadErrors, offerTemplateController.uploadAsset);
router.delete("/offer-letter-templates/:id/assets/:kind", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "HR"), offerTemplateController.removeAsset);
router.post("/offer-letter-templates/:id/pdf/:role", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "HR"), documentUploader().single("file"), handleUploadErrors, offerTemplateController.uploadPdf);
router.delete("/offer-letter-templates/:id/pdf/:role", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "HR"), offerTemplateController.removePdf);
router.put(
  "/",
  authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"),
  orgController.update,
);
router.post("/logo", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN"), logoFields, handleUploadErrors, orgController.uploadLogo);
router.delete("/logo", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN"), orgController.removeLogo);
module.exports = router;
