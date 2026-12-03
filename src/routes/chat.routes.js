const express = require("express");
const chatController = require("../controllers/chat.controller");
const { authenticate, authorizeRoles } = require("../middleware/auth.middleware");
const { imageUploader, handleUploadErrors } = require("../middleware/upload.middleware");

const router = express.Router();
router.use(authenticate);

router.get("/teammates", chatController.teammates);
router.get("/threads", chatController.threads);
router.post("/threads", chatController.open);
// Creating and managing channels is restricted to workspace admins and HR.
router.post("/groups", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"), chatController.createGroup);
router.patch("/groups/:threadId", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"), chatController.updateGroup);
router.post("/groups/:threadId/avatar", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"), imageUploader().single("avatar"), handleUploadErrors, chatController.uploadGroupAvatar);
router.get("/groups/:threadId/avatar-file", chatController.groupAvatarFile);
router.delete("/groups/:threadId", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"), chatController.deleteGroup);
router.get("/threads/:threadId/messages", chatController.messages);
router.post("/threads/:threadId/messages", chatController.send);
router.delete("/threads/:threadId/messages/:messageId", chatController.deleteMessage);
router.delete("/threads/:threadId/messages", chatController.clear);

module.exports = router;
