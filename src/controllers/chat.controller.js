const chatService = require("../services/chat.service");
const { sendControllerError } = require("../utils/controllerError");

module.exports = {
  async teammates(req, res) {
    try {
      const data = await chatService.listTeammates(
        req.user.organizationId,
        req.user.id,
        req.query,
      );
      return res.json({ success: true, data });
    } catch (err) {
      return sendControllerError(res, err);
    }
  },
  async threads(req, res) {
    try {
      const data = await chatService.listThreads(
        req.user.organizationId,
        req.user.id,
        req.query,
      );
      return res.json({ success: true, data });
    } catch (err) {
      return sendControllerError(res, err);
    }
  },
  async open(req, res) {
    try {
      const data = await chatService.openDirect(
        req.user.organizationId,
        req.user.id,
        req.body.userId,
      );
      return res.json({ success: true, data });
    } catch (err) {
      return sendControllerError(res, err);
    }
  },
  async createGroup(req, res) {
    try {
      const data = await chatService.createGroup(
        req.user.organizationId,
        req.user.id,
        req.body,
      );
      return res.status(201).json({ success: true, data });
    } catch (err) {
      return sendControllerError(res, err);
    }
  },
  async updateGroup(req, res) {
    try {
      const data = await chatService.updateGroup(req.user.organizationId, req.params.threadId, req.body);
      return res.json({ success: true, data });
    } catch (err) {
      return sendControllerError(res, err);
    }
  },
  async uploadGroupAvatar(req, res) {
    try {
      const avatarService = require("../services/avatar.service");
      const uploaded = await avatarService.uploadAvatarFile(req);
      const data = await chatService.setGroupAvatar(req.user.organizationId, req.params.threadId, uploaded);
      return res.json({ success: true, data, message: "Channel avatar updated" });
    } catch (err) {
      return sendControllerError(res, err, { fallbackMessage: "Channel avatar could not be updated" });
    }
  },
  async groupAvatarFile(req, res) {
    try {
      const key = await chatService.getGroupAvatar(req.user.organizationId, req.user.id, req.params.threadId);
      const expectedPrefix = `organizations/${encodeURIComponent(String(req.user.organizationId))}/avatars/`;
      if (!key.startsWith(expectedPrefix)) return sendControllerError(res, Object.assign(new Error("Invalid avatar reference"), { statusCode: 403 }));
      const file = await require("../config/s3").getFileContent(key, req.user.organizationId);
      if (!["image/jpeg", "image/png", "image/webp", "image/gif"].includes(file.contentType)) return sendControllerError(res, Object.assign(new Error("Unsupported avatar content"), { statusCode: 415 }));
      res.setHeader("Content-Type", file.contentType);
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      return res.status(200).send(file.buffer);
    } catch (err) {
      return sendControllerError(res, err, { fallbackMessage: "Failed to load channel avatar" });
    }
  },
  async deleteGroup(req, res) {
    try {
      const data = await chatService.deleteGroup(req.user.organizationId, req.params.threadId);
      return res.json({ success: true, data, message: "Channel deleted" });
    } catch (err) {
      return sendControllerError(res, err);
    }
  },
  async messages(req, res) {
    try {
      const data = await chatService.getMessages(
        req.user.organizationId,
        req.user.id,
        req.params.threadId,
        req.query,
      );
      return res.json({ success: true, data });
    } catch (err) {
      return sendControllerError(res, err);
    }
  },
  async send(req, res) {
    try {
      const data = await chatService.sendMessage(
        req.user.organizationId,
        req.user.id,
        req.params.threadId,
        req.body.body || req.body.message || req.body.text,
      );
      return res.status(201).json({ success: true, data });
    } catch (err) {
      return sendControllerError(res, err);
    }
  },
  async deleteMessage(req, res) {
    try {
      const data = await chatService.deleteMessage(req.user.organizationId, req.user.id, req.params.threadId, req.params.messageId, req.user.role);
      return res.json({ success: true, data, message: "Message deleted" });
    } catch (err) {
      return sendControllerError(res, err);
    }
  },
  async clear(req, res) {
    try {
      const data = await chatService.clearChat(req.user.organizationId, req.user.id, req.params.threadId);
      return res.json({ success: true, data, message: "Chat cleared" });
    } catch (err) {
      return sendControllerError(res, err);
    }
  },
};
