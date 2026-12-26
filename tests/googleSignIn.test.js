// Sign-in through both factors: Google or password first, then the authenticator code.
const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const bcrypt = require("bcryptjs");
const { mockPrisma } = require("./helpers/mockPrisma");

process.env.GOOGLE_CLIENT_ID = "test-client-id";
process.env.JWT_SECRET ||= "test-access-secret-test-access-secret";
process.env.JWT_REFRESH_SECRET ||= "test-refresh-secret-test-refresh-secret";

let account;
let sessions;
mockPrisma({
  user: {
    findMany: async () => [account],
    findUnique: async () => account,
    update: async ({ data }) => Object.assign(account, data),
  },
  refreshToken: {
    create: async () => {
      sessions += 1;
      return {};
    },
  },
});

const authService = require("../src/services/auth.service");
const authController = require("../src/controllers/auth.controller");
const totp = require("../src/utils/totp");
const realFetch = global.fetch;
const PASSWORD = "Synthetic@Pass123";
const passwordHash = bcrypt.hashSync(PASSWORD, 4);
let secret;

const fakeResponse = () => {
  const res = { statusCode: 200, cookies: [], body: null };
  res.status = (code) => ((res.statusCode = code), res);
  res.json = (body) => ((res.body = body), res);
  res.cookie = (name) => (res.cookies.push(name), res);
  return res;
};

const firstSteps = {
  Google: () => authService.loginWithGoogle("id-token", "web"),
  password: () => authService.login("person@example.com", PASSWORD, "web"),
};

beforeEach(() => {
  sessions = 0;
  secret = totp.generateSecret();
  account = {
    id: "user-1",
    organizationId: "org-1",
    role: "HR_ADMIN",
    email: "person@example.com",
    passwordHash,
    isActive: true,
    emailVerifiedAt: new Date(),
    organization: { id: "org-1" },
    employee: null,
    twoFactorEnabledAt: new Date(),
    twoFactorSecret: totp.encryptSecret(secret),
    twoFactorBackupCodes: [totp.hashBackupCode("ABCDE-FGHJK")],
  };
  global.fetch = async () => ({
    json: async () => ({ email: "person@example.com", email_verified: "true", aud: "test-client-id" }),
  });
});
afterEach(() => {
  global.fetch = realFetch;
});

for (const [name, firstStep] of Object.entries(firstSteps)) {
  describe(`${name} sign-in with two-step verification`, () => {
    it("issues a session only after a valid code", async () => {
      const challenge = await firstStep();
      assert.equal(challenge.twoFactorRequired, true);
      assert.equal(challenge.accessToken, undefined);
      assert.equal(challenge.refreshToken, undefined);
      assert.equal(sessions, 0);

      await assert.rejects(() => authService.verifyTwoFactorLogin(challenge.challengeToken, "abcdef"), /invalid/);
      assert.equal(sessions, 0);

      const code = totp.totp(secret);
      const signedIn = await authService.verifyTwoFactorLogin(challenge.challengeToken, code);
      assert.ok(signedIn.accessToken);
      assert.ok(signedIn.refreshToken);
      assert.equal(sessions, 1);

      // The same code cannot be replayed.
      await assert.rejects(() => authService.verifyTwoFactorLogin(challenge.challengeToken, code), /invalid/);
      assert.equal(sessions, 1);
    });

    it("accepts a backup code once", async () => {
      const { challengeToken } = await firstStep();
      await authService.verifyTwoFactorLogin(challengeToken, "ABCDE-FGHJK");
      await assert.rejects(() => authService.verifyTwoFactorLogin(challengeToken, "ABCDE-FGHJK"), /invalid/);
      assert.equal(sessions, 1);
    });

    it("refuses the second step once the account is deactivated or removed", async () => {
      for (const change of [
        { isActive: false },
        { employee: { id: "emp-1", deletedAt: new Date() } },
        { organization: { id: "org-1", deletedAt: new Date() } },
      ]) {
        Object.assign(account, { isActive: true, employee: null, organization: { id: "org-1" } });
        const { challengeToken } = await firstStep();
        Object.assign(account, change);
        await assert.rejects(
          () => authService.verifyTwoFactorLogin(challengeToken, totp.totp(secret)),
          /can no longer sign in/,
        );
      }
      assert.equal(sessions, 0);
    });
  });
}

describe("Google sign-in", () => {
  it("answers with a challenge and no session cookie", async () => {
    const res = fakeResponse();
    await authController.loginWithGoogle({ body: { idToken: "id-token", client: "web" }, headers: {} }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.twoFactorRequired, true);
    assert.ok(res.body.data.challengeToken);
    assert.equal(res.body.data.accessToken, undefined);
    assert.deepEqual(res.cookies, []);
  });

  it("signs in directly when two-step verification is off", async () => {
    account.twoFactorEnabledAt = null;
    const result = await authService.loginWithGoogle("id-token", "web");
    assert.ok(result.accessToken);
    assert.equal(sessions, 1);
  });

  it("refuses a removed employee profile", async () => {
    account.employee = { id: "emp-1", deletedAt: new Date() };
    await assert.rejects(() => authService.loginWithGoogle("id-token", "web"), /has been removed/);
    assert.equal(sessions, 0);
  });
});
