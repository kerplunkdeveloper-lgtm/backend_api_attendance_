const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");

// Uses the REAL s3.js (only the network call is faked), so its folder allow-list is exercised.
describe("company request photo storage", () => {
  let aws;
  let originalSend;
  const puts = [];

  before(() => {
    process.env.AWS_ACCESS_KEY_ID = "test";
    process.env.AWS_SECRET_ACCESS_KEY = "test";
    process.env.AWS_REGION = "ap-south-1";
    process.env.S3_BUCKET_NAME = "test-bucket";
    aws = require("@aws-sdk/client-s3");
    originalSend = aws.S3Client.prototype.send;
    aws.S3Client.prototype.send = async (command) => { puts.push(command.input.Key); return {}; };
  });
  after(() => { aws.S3Client.prototype.send = originalSend; });

  it("S3 accepts the company-requests folder and keeps the key inside the organization", async () => {
    const s3 = require("../src/config/s3");
    const result = await s3.uploadBuffer(Buffer.from("img"), { organizationId: "org-1", folder: "company-requests", contentType: "image/png" });
    assert.match(result.key, /^organizations\/org-1\/company-requests\/[0-9a-f-]{36}$/);
    assert.doesNotThrow(() => s3.validateStorageKey(result.key, "org-1"));
    assert.throws(() => s3.validateStorageKey(result.key, "org-2"), /File access denied/);
    await assert.rejects(() => s3.uploadBuffer(Buffer.from("x"), { organizationId: "org-1", folder: "not-a-folder" }), /Invalid S3 upload request/);
    assert.equal(puts.length, 1);
  });

  it("the controller shows a storage outage message but hides unexpected errors", async () => {
    const controller = require("../src/controllers/company-request.controller");
    const service = require("../src/services/company-request.service");
    const original = service.meta;
    const call = async (error) => {
      service.meta = async () => { throw error; };
      let out = {};
      const res = { status(code) { out.code = code; return this; }, json(body) { out.body = body; return this; } };
      const log = console.error; console.error = () => {};
      try { await controller.meta({ user: { organizationId: "org-1" }, method: "GET" }, res); } finally { console.error = log; }
      return out;
    };
    try {
      const outage = await call(Object.assign(new Error("The photo could not be uploaded right now."), { statusCode: 503 }));
      assert.equal(outage.code, 503);
      assert.match(outage.body.message, /photo could not be uploaded/);
      const bug = await call(new Error("secret internal detail"));
      assert.equal(bug.code, 500);
      assert.equal(bug.body.message, "Something went wrong. Please try again.");
      assert.equal((await call(Object.assign(new Error("Nope"), { statusCode: 404 }))).body.message, "Nope");
    } finally { service.meta = original; }
  });
});
