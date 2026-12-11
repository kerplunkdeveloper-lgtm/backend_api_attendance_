const { Resend } = require("resend");

/**
 * Resend transactional email provider.
 *
 * Keep this provider small and provider-shaped so the rest of the application
 * can use the same email service for OTPs, password resets, invites, and
 * notifications without knowing which vendor delivered the message.
 */
class ResendEmailService {
  constructor() {
    this.apiKey = String(process.env.RESEND_API_KEY || "").trim();
    const configuredFrom = String(
      process.env.RESEND_FROM_EMAIL || process.env.EMAIL_FROM || "",
    ).trim();
    const parsedFrom = configuredFrom.match(/^(.+?)\s*<([^<>\s]+@[^<>\s]+)>$/);
    this.fromEmail = String(parsedFrom?.[2] || configuredFrom).trim();
    this.fromName = String(
      process.env.RESEND_FROM_NAME || parsedFrom?.[1] || "Clocked",
    ).trim();
    this.client = this.apiKey ? new Resend(this.apiKey) : null;
    // Resend's default team API limit is 10 requests/second. Keep this process
    // below that ceiling so bursts of transactional notifications are paced.
    this.sendIntervalMs = 125;
    this.lastSendStartedAt = 0;
    this.sendQueue = Promise.resolve();
  }

  isReady() {
    return Boolean(this.client && this.fromEmail);
  }

  async waitForSendSlot() {
    const task = this.sendQueue.then(async () => {
      const waitMs = Math.max(0, this.lastSendStartedAt + this.sendIntervalMs - Date.now());
      if (waitMs) await new Promise((resolve) => setTimeout(resolve, waitMs));
      this.lastSendStartedAt = Date.now();
    });
    this.sendQueue = task.catch(() => {});
    return task;
  }

  async sendEmail({ to, subject, html, text, attachments = [], idempotencyKey }) {
    if (!this.isReady()) {
      return {
        success: false,
        provider: "RESEND",
        error: "Resend API key or from address is not configured",
      };
    }

    const recipients = (Array.isArray(to) ? to : [to])
      .map((recipient) => (typeof recipient === "string" ? recipient.trim() : recipient?.email))
      .filter(Boolean);

    if (!recipients.length) {
      return { success: false, provider: "RESEND", error: "No valid recipient email provided" };
    }

    const payload = {
      from: this.fromName ? `${this.fromName} <${this.fromEmail}>` : this.fromEmail,
      to: recipients,
      subject: subject || "Clocked Notification",
      html: html || (text ? `<p>${text}</p>` : "<p>Clocked Notification</p>"),
      ...(text ? { text } : {}),
      ...(attachments.length ? { attachments } : {}),
    };

    try {
      await this.waitForSendSlot();
      const { data, error, headers } = await this.client.emails.send(
        payload,
        idempotencyKey ? { idempotencyKey } : undefined,
      );
      if (error) {
        console.error("[ResendEmailService] Send failed:", error);
        return {
          success: false,
          provider: "RESEND",
          error: error.message || String(error),
          code: error.name,
          statusCode: error.statusCode,
          retryAfter: Number(headers?.["retry-after"]) || null,
        };
      }

      console.log(`[ResendEmailService] Sent successfully. emailId: ${data?.id || "unknown"}`);
      return { success: true, provider: "RESEND", id: data?.id };
    } catch (error) {
      console.error("[ResendEmailService] Error sending email:", error.message || error);
      return {
        success: false,
        provider: "RESEND",
        error: error.message || String(error),
        code: error.name,
        statusCode: error.statusCode,
      };
    }
  }
}

module.exports = new ResendEmailService();
