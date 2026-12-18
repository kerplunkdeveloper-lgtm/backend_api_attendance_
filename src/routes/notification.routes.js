const express = require("express");
const { emailLogoUrl } = require("../utils/emailAssets");
const notificationService = require("../services/notification.service");
const emailService = require("../services/email.service");
const whatsappService = require("../services/whatsapp.service");
const fcmService = require("../services/firebase-messaging.service");
const {
  authenticate,
  authorizeRoles,
} = require("../middleware/auth.middleware");

const router = express.Router();
const { DEFAULT_TIMEZONE } = require("../utils/datetime");

router.use(authenticate);

// Diagnostics and broadcast triggers expose provider config and can send mail to
// arbitrary addresses, so they are administrator-only.
const adminOnly = authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN");
const adminOrHr = authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR");

// Get my notifications
router.get("/", async (req, res) => {
  try {
    const result = await notificationService.getUserNotifications(
      req.user.id,
      req.user.organizationId,
    );
    // `data` mirrors `notifications` so clients using the standard envelope work.
    return res.json({ ...result, data: result.notifications });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Firebase Cloud Messaging token lifecycle. Tokens are scoped to the logged-in
// user and may move when the same browser signs into another account.
router.get("/fcm/config", (req, res) => {
  return res.json({
    success: true,
    provider: "FCM",
    enabled: fcmService.configured,
    message: fcmService.configured
      ? "Firebase Cloud Messaging is ready."
      : "Firebase Admin credentials are not configured on the server.",
  });
});

router.post("/fcm/token", async (req, res) => {
  try {
    const token = String(req.body?.token || "").trim();
    if (!token || token.length > 4096) {
      return res.status(400).json({ success: false, message: "A valid Firebase registration token is required." });
    }
    await require("../config/database").fcmToken.upsert({
      where: { token },
      create: { organizationId: req.user.organizationId, userId: req.user.id, token, userAgent: req.get("user-agent") || null },
      update: { organizationId: req.user.organizationId, userId: req.user.id, userAgent: req.get("user-agent") || null, lastSeenAt: new Date() },
    });
    return res.json({ success: true, message: "Firebase notifications enabled." });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

router.delete("/fcm/token", async (req, res) => {
  try {
    const token = String(req.body?.token || "").trim();
    if (token) {
      await require("../config/database").fcmToken.deleteMany({ where: { token, userId: req.user.id } });
    }
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Any authenticated role may dismiss its own notification.
router.delete("/:id", async (req, res) => {
  try {
    const result = await notificationService.deleteNotification(
      req.params.id,
      req.user.id,
      req.user.organizationId,
    );
    if (!result.count) return res.status(404).json({ success: false, message: "Notification not found." });
    return res.json({ success: true, message: "Notification deleted." });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Communication channels health and configuration status
router.get("/communication-status", adminOnly, async (req, res) => {
  try {
    const connectionStatus = await emailService.verifyConnection();
    return res.json({
      success: true,
      email: {
        isConfigured: connectionStatus.activeProvider !== "SIMULATION",
        activeProvider: connectionStatus.activeProvider,
        resend: connectionStatus.resend,
        from: connectionStatus.resend?.configured
          ? connectionStatus.resend.fromEmail
          : process.env.RESEND_FROM_EMAIL || process.env.EMAIL_FROM || null,
      },
      whatsapp: {
        isConfigured: whatsappService.isConfigured,
        provider: "Twilio",
        senderNumber:
          process.env.TWILIO_WHATSAPP_NUMBER || "whatsapp:+14155238886",
        mode: whatsappService.isConfigured ? "LIVE" : "SIMULATION",
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Diagnostic endpoint: Dispatch test email
router.post("/test-email", adminOnly, async (req, res) => {
  try {
    const recipient = req.body.to || req.user.email;
    if (!recipient) {
      return res
        .status(400)
        .json({
          success: false,
          message: "Target email address required in 'to' body field",
        });
    }

    const testHtml = await emailService.buildHtmlTemplate({
      title: "Clocked Test Notification",
      badge: "Diagnostic Test",
      badgeColor: "#10b981",
      companyName: req.user.organization?.name,
      companyLogoUrl: emailLogoUrl(req.user.organization),
      contentHtml: `
        <p class="text">Hello <strong>${req.user.name || "Colleague"}</strong>,</p>
        <p class="text">This is a verified test email sent from the <strong>Clocked Automation & Communication Gateway</strong>.</p>
        <div class="info-card">
          <div class="info-row"><span class="info-label">Sender:</span><span class="info-value">Clocked Automated Dispatch</span></div>
          <div class="info-row"><span class="info-label">Recipient:</span><span class="info-value">${recipient}</span></div>
          <div class="info-row"><span class="info-label">Status:</span><span class="info-value" style="color:#10b981;font-weight:bold;">Operational</span></div>
        </div>
      `,
      ctaText: "Open Clocked Portal",
      ctaUrl: process.env.FRONTEND_URL || "http://localhost:3000",
    });

    const result = await emailService.sendEmail({
      to: recipient,
      subject: "[Clocked Diagnostic] System Communication Test",
      html: testHtml,
    });

    return res.json({
      success: true,
      message: `Test email dispatched to ${recipient}`,
      deliveryResult: result,
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Diagnostic endpoint: Dispatch test WhatsApp alert
router.post("/test-whatsapp", adminOnly, async (req, res) => {
  try {
    const recipient = req.body.to || req.user.phone;
    if (!recipient) {
      return res
        .status(400)
        .json({
          success: false,
          message: "Target phone number required in 'to' body field",
        });
    }

    const result = await whatsappService.sendMessage({
      to: recipient,
      message: `*Clocked Notification System Test* 🚀\nHello ${req.user.name || "User"},\nYour Clocked WhatsApp alerts are active and running!\nTime: ${new Date().toLocaleTimeString("en-IN", { timeZone: DEFAULT_TIMEZONE, hour: "2-digit", minute: "2-digit", hour12: true })}`,
    });

    return res.json({
      success: true,
      message: `Test WhatsApp message processed for ${recipient}`,
      deliveryResult: result,
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Mark single notification as read
router.put("/:id/read", async (req, res) => {
  try {
    await notificationService.markAsRead(req.params.id, req.user.id);
    return res.json({ success: true, message: "Notification marked as read" });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Mark all as read
router.put("/read-all", async (req, res) => {
  try {
    await notificationService.markAllAsRead(
      req.user.id,
      req.user.organizationId,
    );
    return res.json({
      success: true,
      message: "All notifications marked as read",
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Trigger daily reminders (morning before shift start, evening after shift end). Admin trigger ignores the clock window.
// Announce one message to every active user in the organization (admin and HR)
router.post("/broadcast", adminOrHr, async (req, res) => {
  try {
    const title = String(req.body?.title || "").trim();
    const message = String(req.body?.message || "").trim();
    if (!title || title.length > 120) {
      return res.status(400).json({ success: false, message: "Title is required (max 120 characters)" });
    }
    if (!message || message.length > 1000) {
      return res.status(400).json({ success: false, message: "Message is required (max 1000 characters)" });
    }

    const result = await notificationService.broadcastToOrganization(req.user.organizationId, {
      title,
      message,
      type: "SYSTEM",
    });
    return res.json({
      success: true,
      message: `Notification sent to ${result.sent} people`,
      data: result,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

router.post("/trigger-reminders", adminOnly, async (req, res) => {
  try {
    // Postman/legacy clients send `type`; the web app sends `reminderType`.
    const reminderType = req.body.reminderType || req.body.type || "ALL";
    let morningResult = { sentCount: 0 };
    let eveningResult = { sentCount: 0 };

    if (reminderType === "MORNING" || reminderType === "ALL") {
      morningResult = await notificationService.sendMorningCheckInReminders(
        req.user.organizationId,
      );
    }
    if (reminderType === "EVENING" || reminderType === "ALL") {
      eveningResult = await notificationService.sendEveningCheckOutReminders(
        req.user.organizationId,
      );
    }

    return res.json({
      success: true,
      message: "Daily attendance reminders evaluated successfully",
      data: {
        morning: morningResult,
        evening: eveningResult,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
