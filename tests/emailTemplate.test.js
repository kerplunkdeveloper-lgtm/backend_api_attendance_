const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

process.env.JWT_SECRET = "test-secret-for-email-assets";
process.env.BACKEND_PUBLIC_URL = "https://api.example.com";
process.env.FRONTEND_URL = "https://app.example.com";

const assets = require("../src/utils/emailAssets");

const KEY = "organizations/org_1/branding/123e4567-e89b-12d3-a456-426614174000";

test("a private logo becomes a public signed link that only opens that file", () => {
  const url = new URL(assets.emailLogoUrl({ logoStorageKey: KEY, logoUrl: null }));
  assert.equal(url.origin, "https://api.example.com");
  assert.match(url.pathname, /^\/api\/public\/email-assets\/branding\/org_1\/123e4567-e89b-12d3-a456-426614174000\.png$/);
  const [, , , , folder, orgId, file] = url.pathname.split("/");
  const signature = url.searchParams.get("s");
  assert.equal(assets.resolveEmailAssetKey({ folder, orgId, file, signature }), KEY);
  // A changed file name, organisation or folder, or a missing signature, is refused.
  assert.equal(assets.resolveEmailAssetKey({ folder, orgId, file: "00000000-0000-0000-0000-000000000000.png", signature }), null);
  assert.equal(assets.resolveEmailAssetKey({ folder, orgId: "org_2", file, signature }), null);
  assert.equal(assets.resolveEmailAssetKey({ folder: "documents", orgId, file, signature }), null);
  assert.equal(assets.resolveEmailAssetKey({ folder, orgId, file, signature: "" }), null);
});

test("only public https logos are used; localhost and plain http are dropped", () => {
  assert.equal(assets.emailLogoUrl({ logoUrl: "https://cdn.example.com/logo.png" }), "https://cdn.example.com/logo.png");
  assert.equal(assets.emailLogoUrl({ logoUrl: "http://cdn.example.com/logo.png" }), null);
  assert.equal(assets.emailLogoUrl({ logoUrl: "https://localhost/logo.png" }), null);
  assert.equal(assets.emailLogoUrl(null), null);
});

test("the public route serves a signed image and refuses everything else", async () => {
  const s3Path = require.resolve("../src/config/s3");
  const png = Buffer.from("89504e470d0a1a0a", "hex");
  require.cache[s3Path] = {
    id: s3Path, filename: s3Path, loaded: true,
    exports: { getFileContent: async (key) => (key === KEY ? { buffer: png, contentType: "image/png" } : { buffer: Buffer.from("<svg/>"), contentType: "image/svg+xml" }) },
  };
  const express = require("express");
  const app = express();
  app.use("/api/public/email-assets", require("../src/routes/email-assets.routes"));
  const server = http.createServer(app).listen(0);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const signed = new URL(assets.emailLogoUrl({ logoStorageKey: KEY }));
    const ok = await fetch(`${base}${signed.pathname}${signed.search}`);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("content-type"), "image/png");
    assert.equal(ok.headers.get("cross-origin-resource-policy"), "cross-origin");
    assert.equal((await fetch(`${base}${signed.pathname}?s=bad`)).status, 404);
    assert.equal((await fetch(`${base}${signed.pathname}`)).status, 404);
  } finally {
    server.close();
  }
});

test("the email shell shows the logo and profile photo and keeps its styling inline", async () => {
  const emailService = require("../src/services/email.service");
  const html = await emailService.buildHtmlTemplate({
    title: "Hello", badge: "Test", contentHtml: '<p class="text">Body</p><div class="info-card"><div class="info-row"><span class="info-label">A</span><span class="info-value">B</span></div></div>',
    ctaText: "Open", ctaUrl: "https://app.example.com/x", companyName: "Acme Co",
    companyLogoUrl: assets.emailLogoUrl({ logoStorageKey: KEY }), profileImageUrl: "https://cdn.example.com/me.jpg", profileName: "Priya",
  });
  assert.match(html, /<img src="https:\/\/api\.example\.com\/api\/public\/email-assets\/branding\/org_1\//);
  assert.match(html, /<img src="https:\/\/cdn\.example\.com\/me\.jpg"/);
  assert.match(html, /<p class="text" style="font-size:15px/);
  assert.match(html, /info-label" style="display:table-cell/);
  assert.match(html, /href="mailto:[^"\s]+" style=/, "the support link is well formed");
  assert.doesNotMatch(html, /href="[^"]*\sstyle=/, "no attribute is swallowed by an unclosed quote");
});

test("without a usable logo the company initials are shown, never a broken image", async () => {
  const emailService = require("../src/services/email.service");
  const html = await emailService.buildHtmlTemplate({ title: "Hi", contentHtml: "<p>x</p>", companyName: "Acme Co", companyLogoUrl: "https://localhost/logo.png" });
  assert.doesNotMatch(html, /<img /);
  assert.match(html, />AC</);
});

test("every message is sent with a plain-text twin", async () => {
  const emailService = require("../src/services/email.service");
  let sent;
  emailService.resendService = { isReady: () => true, sendEmail: async (payload) => { sent = payload; return { success: true, id: "1" }; } };
  await emailService.sendEmail({ to: "a@b.com", subject: "s", html: '<p>Hello <strong>there</strong></p><a href="https://x.test/go">Open</a>' });
  assert.match(sent.text, /Hello there/);
  assert.match(sent.text, /Open \(https:\/\/x\.test\/go\)/);
});

test("leave and payslip emails carry the employee's profile photo", async () => {
  const emailService = require("../src/services/email.service");
  const photo = assets.emailAvatarUrl({ avatarStorageKey: "organizations/org_1/avatars/123e4567-e89b-12d3-a456-426614174001" });
  assert.match(photo, /email-assets\/avatars\/org_1\//);
  let sent;
  emailService.resendService = { isReady: () => true, sendEmail: async (payload) => { sent = payload; return { success: true, id: "1" }; } };
  await emailService.sendLeaveStatusEmail("a@b.com", "Priya <Raman>", { status: "APPROVED", startDate: new Date(), endDate: new Date(), totalDays: 1, companyName: "Acme", profileImageUrl: photo });
  assert.ok(sent.html.includes(photo.replace(/&/g, "&amp;")) || sent.html.includes(photo));
  assert.match(sent.html, /alt="Priya &lt;Raman&gt;"/, "the name is escaped once, not twice");
  await emailService.sendPayslipDisbursedEmail("a@b.com", "Priya", { month: 1, year: 2027, companyName: "Acme", profileImageUrl: photo });
  assert.match(sent.html, /email-assets\/avatars\//);
});
