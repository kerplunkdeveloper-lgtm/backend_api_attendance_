const bcrypt = require("bcryptjs");
const { emailLogoUrl } = require("../utils/emailAssets");
const crypto = require("crypto");
const prisma = require("../config/database");
const {
  generateAccessToken,
  generateRefreshToken,
  verifyRefreshToken,
  generatePasswordResetToken,
  verifyPasswordResetToken,
  generateTwoFactorChallengeToken,
  verifyTwoFactorChallengeToken,
} = require("../utils/jwt");
const emailService = require("./email.service");
const { organizationWithSubscription, WITH_SECRETS } = require("../utils/prismaSelects");
const { resolveAvatarUrl } = require("../utils/avatar");
const { getNextEmployeeCode } = require("../utils/employeeCode");
const { getSessionMaxAgeMs, getSessionExpiryMessage } = require("../utils/sessionPolicy");

const { PLAN_CONFIGS, SUBSCRIPTION_PLANS, isPaidPlan, addBillingPeriod } = require("../config/plans");
const { presentAuthUser } = require("./entitlement.service");
const auditService = require("./audit.service");
const billingService = require("./billing.service");
const {
  generateSecret,
  encryptSecret,
  decryptSecret,
  verifyTotp,
  generateBackupCodes,
  hashBackupCode,
  otpauthUrl,
} = require("../utils/totp");

const { verifyPassword } = require("../utils/passwordVerifier");

const LAST_LOGIN_REFRESH_MS = 10 * 60 * 1000;
const MIN_PASSWORD_LENGTH = 8;
const VERIFICATION_CODE_TTL_MS = 15 * 60 * 1000;

// An employee signs in with the office email, personal email, employee code, or profile phone.
const emailIdentityWhere = (email) => ({
  OR: [
    { email: { equals: email, mode: "insensitive" } },
    { employee: { is: { personalEmail: { equals: email, mode: "insensitive" }, deletedAt: null } } },
  ],
});

const normalizePhoneIdentifier = (phone) => String(phone || "").replace(/[\s()\-]/g, "");

const phoneIdentityWhere = (phone) => {
  const normalized = normalizePhoneIdentifier(phone);
  const digits = normalized.replace(/^\+/, "");
  const values = new Set([normalized, digits]);
  if (/^\d{10}$/.test(digits)) values.add(`+91${digits}`);
  if (/^91\d{10}$/.test(digits)) values.add(`+${digits}`);
  return { employee: { is: { phone: { in: [...values] }, deletedAt: null } } };
};

const generateVerificationCode =() => String(crypto.randomInt(0, 1000000)).padStart(6, "0");

// Refresh tokens are bearer credentials. Persist only a deterministic digest
// so a database read cannot be turned directly into an authenticated session.
const hashRefreshToken = (token) =>
  crypto.createHash("sha256").update(String(token)).digest("hex");

const issueRefreshToken = async (userId, tokenPayload) => {
  const sessionPayload = {
    ...tokenPayload,
    sessionStartedAt: tokenPayload.sessionStartedAt || Date.now(),
  };
  const refreshToken = generateRefreshToken(sessionPayload);
  await prisma.refreshToken.create({
    data: {
      userId,
      token: hashRefreshToken(refreshToken),
      expiresAt: new Date(Date.now() + (Number.isFinite(getSessionMaxAgeMs(tokenPayload?.role)) ? getSessionMaxAgeMs(tokenPayload?.role) : 100 * 365 * 24 * 60 * 60 * 1000)),
    },
  });
  return refreshToken;
};

/**
 * Returns an error message when the password is unacceptable, or null when it passes.
 */
const validatePasswordStrength = (password) => {
  if (!password || typeof password !== "string") {
    return "Password is required.";
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    return `Password must be at least ${MIN_PASSWORD_LENGTH} characters long.`;
  }
  if (!/[a-zA-Z]/.test(password) || !/[0-9]/.test(password)) {
    return "Password must contain at least one letter and one number.";
  }
  return null;
};

/**
 * Public self-serve signup. This always provisions a NEW workspace and makes the
 * caller its COMPANY_ADMIN. Joining an existing organization is only possible via
 * an authenticated invite (POST /api/employees/invite) — accepting an
 * organizationId or role from an anonymous request body would let anyone who
 * learns another tenant's id create an admin account inside it.
 */
const register = async ({
  email,
  password,
  organizationName,
  firstName,
  lastName,
  employeeCode,
  subscriptionPlan,
  billingCycle,
}) => {
  const cleanEmail = email.trim().toLowerCase();

  const passwordError = validatePasswordStrength(password);
  if (passwordError) {
    const err = new Error(passwordError);
    err.statusCode = 400;
    throw err;
  }

  // Email is unique per organization, not globally. A consultant can belong
  // to more than one workspace with the same address.

  // Paid selections are remembered for checkout, but the workspace always
  // starts on a trial. Unlocking a paid entitlement requires a verified order.
  const requestedPlanKey = (subscriptionPlan || "FREE_TRIAL").toUpperCase();
  const requestedPaid = isPaidPlan(requestedPlanKey);
  const planMeta = PLAN_CONFIGS.FREE_TRIAL;
  const cycle = (billingCycle || "MONTHLY").toUpperCase() === "ANNUAL" ? "ANNUAL" : "MONTHLY";

  const now = new Date();
  const trialEndsAt = new Date(now.getTime() + planMeta.trialDays * 24 * 60 * 60 * 1000);

  let finalOrgId;

  {
    const org = await prisma.organization.create({
      data: {
        name: organizationName || "Default Organization",
        subscriptionPlan: planMeta.plan,
        subscriptionStatus: planMeta.status,
        trialEndsAt,
        subscriptionExpiresAt: trialEndsAt,
        maxEmployees: planMeta.maxEmployees,
        planLocked: false,
        planActivatedAt: now,
        subscription: {
          create: {
            plan: planMeta.plan,
            status: planMeta.status,
            billingCycle: cycle,
            price: 0,
            maxEmployees: planMeta.maxEmployees,
            maxBranches: planMeta.maxBranches,
            hasGeofence: planMeta.hasGeofence,
            hasPayroll: planMeta.hasPayroll,
            hasShiftPlanner: planMeta.hasShiftPlanner,
            hasApiAccess: planMeta.hasApiAccess,
            trialEndsAt,
            currentPeriodEnd: trialEndsAt,
          },
        },
      },
    });
    finalOrgId = org.id;

    // Automatically provision default branch, shift, departments, and leave types for this fresh organization
    try {
      await prisma.branch.create({
        data: {
          organizationId: finalOrgId,
          name: "Main Head Office",
          address: "100 Corporate Boulevard, Business District",
          latitude: 11.9344,
          longitude: 79.8358,
          radiusMeters: 300,
        },
      });

      await prisma.shift.create({
        data: {
          organizationId: finalOrgId,
          name: "General Shift (09:00 - 18:00)",
          startTime: "09:00",
          endTime: "18:00",
          graceMinutes: 15,
          workingDays: "1,2,3,4,5,6",
        },
      });

      const defaultDepts = [
        "IT",
        "Non-IT",
        "Digital Marketing",
        "Human Resources",
        "Finance & Accounts",
        "Sales & Business Development",
        "Operations",
      ];
      for (const dName of defaultDepts) {
        await prisma.department.create({
          data: { organizationId: finalOrgId, name: dName },
        }).catch(() => {});
      }

      const defaultLeaveTypes = [
        { name: "Casual Leave", code: "CL", daysAllowed: 12, isPaid: true },
        { name: "Sick Leave", code: "SL", daysAllowed: 10, isPaid: true },
        { name: "Earned / Annual Leave", code: "AL", daysAllowed: 15, isPaid: true },
        { name: "Unpaid Leave (LWP)", code: "LWP", daysAllowed: 30, isPaid: false },
      ];
      for (const lt of defaultLeaveTypes) {
        await prisma.leaveType.create({
          data: { ...lt, organizationId: finalOrgId },
        }).catch(() => {});
      }
    } catch (provisionErr) {
      console.warn("[Register] Default org entities provisioning warning:", provisionErr.message);
    }
  }

  const salt = await bcrypt.genSalt(10);
  const passwordHash = await bcrypt.hash(password, salt);

  // Generate a readable plan unlock code: WP-XXXX-XXXX-XXXX
  const rawCode = [
    crypto.randomBytes(2).toString("hex").toUpperCase(),
    crypto.randomBytes(2).toString("hex").toUpperCase(),
    crypto.randomBytes(2).toString("hex").toUpperCase(),
  ].join("-");
  const unlockCode = `WP-${rawCode}`;
  const unlockCodeHash = await bcrypt.hash(unlockCode, 10);

  // Store hashed code on org
  await prisma.organization.update({
    where: { id: finalOrgId },
    data: { unlockCode: unlockCodeHash },
  });

  const finalRole = "COMPANY_ADMIN";

  const registerAvatar = resolveAvatarUrl({ firstName, lastName, employeeCode });

  const user = await prisma.user.create({
    data: {
      email: cleanEmail,
      passwordHash,
      role: finalRole,
      organizationId: finalOrgId,
      avatarUrl: registerAvatar,
      ...(firstName
        ? {
            employee: {
              create: {
                organizationId: finalOrgId,
                employeeCode: employeeCode || await getNextEmployeeCode(finalOrgId, prisma, finalRole, organizationName),
                firstName,
                lastName: lastName || null,
                avatarUrl: registerAvatar,
              },
            },
          }
        : {}),
    },
    include: {
      organization: organizationWithSubscription,
         employee: true,
    },
  });

  // Account exists but cannot log in until the email address is confirmed.
  const verificationCode = generateVerificationCode();
  const verificationCodeHash = await bcrypt.hash(verificationCode, 10);
  const verificationExpiresAt = new Date(Date.now() + VERIFICATION_CODE_TTL_MS);

  await prisma.user.update({
    where: { id: user.id },
    data: {
      emailVerificationCodeHash: verificationCodeHash,
      emailVerificationExpiresAt: verificationExpiresAt,
    },
  });

  const loginUrl = `${process.env.FRONTEND_URL || "http://localhost:3000"}/login`;

  // Verification code must reach the inbox before we report success — an
  // unverifiable account is a dead end for the user. The unlock-code email is
  // informational and can be retried silently; verification cannot.
  const verificationResult = await emailService.sendVerificationEmail(
    cleanEmail,
    firstName || "there",
    {
      code: verificationCode,
      expiresIn: "15 minutes",
      companyName: user.organization?.name,
      companyLogoUrl: emailLogoUrl(user.organization),
    },
  );

  if (!verificationResult.success) {
    const err = new Error("We couldn't send your verification email. Please try registering again in a moment.");
    err.statusCode = 502;
    throw err;
  }

  emailService.sendUnlockCodeEmail(
    cleanEmail,
    firstName || "Admin",
    {
      organizationName: organizationName || "Your Organization",
      unlockCode,         // plaintext — only sent once in this email
      plan: planMeta.plan,
      loginUrl,
      companyLogoUrl: emailLogoUrl(user.organization),
    }
  ).catch((err) => console.warn("[Register] Unlock code email failed:", err.message));

  if (process.env.NODE_ENV !== "production") {
    console.log("────────────────────────────────────────────────────────────");
    console.log(`[Register] Organization: ${organizationName || "Default Organization"}`);
    console.log(`[Register] Admin Email : ${cleanEmail}`);
    console.log(`[Register] Verify Code : ${verificationCode}`);
    console.log("────────────────────────────────────────────────────────────");
  }

  return {
    requiresVerification: true,
    email: cleanEmail,
    requiresCheckout: requestedPaid,
    selectedPlan: requestedPaid ? requestedPlanKey : "FREE_TRIAL",
    message: "Account created. Enter the verification code we emailed you to activate your account.",
    // Local development convenience only — never exposed in production.
    ...(process.env.NODE_ENV !== "production" && process.env.EXPOSE_RESET_LINKS === "true"
      ? { verificationCode, simulated: verificationResult.simulated || false }
      : {}),
  };
};

/**
 * Confirms a signup verification code and activates the account. Email is not
 * globally unique, so every account under that address is checked and the one
 * whose stored hash matches the submitted code is the one that gets verified.
 */
const verifyEmail = async (email, code) => {
  const cleanEmail = String(email || "").trim().toLowerCase();
  const cleanCode = String(code || "").trim();

  const candidates = await prisma.user.findMany({
    omit: WITH_SECRETS,
    where: { email: { equals: cleanEmail, mode: "insensitive" }, isActive: true },
    include: {
      organization: organizationWithSubscription,
      employee: { include: { branch: true, shift: true, department: true } },
    },
  });

  for (const candidate of candidates) {
    if (!candidate.emailVerificationCodeHash) continue;
    const matches = await bcrypt.compare(cleanCode, candidate.emailVerificationCodeHash);
    if (!matches) continue;

    if (!candidate.emailVerificationExpiresAt || candidate.emailVerificationExpiresAt < new Date()) {
      const err = new Error("This verification code has expired. Request a new one.");
      err.statusCode = 400;
      throw err;
    }

    const user = await prisma.user.update({
      where: { id: candidate.id },
      data: {
        emailVerifiedAt: new Date(),
        emailVerificationCodeHash: null,
        emailVerificationExpiresAt: null,
      },
      include: {
        organization: organizationWithSubscription,
        employee: { include: { branch: true, shift: true, department: true } },
      },
    });

    const tokenPayload = { userId: user.id, organizationId: user.organizationId, role: user.role };
    const accessToken = generateAccessToken(tokenPayload);
    const refreshToken = await issueRefreshToken(user.id, tokenPayload);

    return {
      accessToken,
      token: accessToken,
      refreshToken,
      user: presentAuthUser(user),
    };
  }

  const err = new Error("That verification code is invalid or has expired.");
  err.statusCode = 400;
  throw err;
};

/**
 * Re-sends a fresh verification code. Always returns a generic message so the
 * endpoint cannot be used to enumerate which addresses have registered.
 */
const resendVerificationCode = async (email) => {
  const cleanEmail = String(email || "").trim().toLowerCase();
  const genericMessage = "If that email address has a pending verification, a new code has been sent.";
  let deliveryFailed = false;

  const candidates = await prisma.user.findMany({
    include: { organization: organizationWithSubscription },
    where: { email: { equals: cleanEmail, mode: "insensitive" }, isActive: true, emailVerifiedAt: null },
  });

  for (const candidate of candidates) {
    const verificationCode = generateVerificationCode();
    const verificationCodeHash = await bcrypt.hash(verificationCode, 10);
    await prisma.user.update({
      where: { id: candidate.id },
      data: {
        emailVerificationCodeHash: verificationCodeHash,
        emailVerificationExpiresAt: new Date(Date.now() + VERIFICATION_CODE_TTL_MS),
      },
    });

    try {
      const result = await emailService.sendVerificationEmail(cleanEmail, "there", {
        code: verificationCode,
        expiresIn: "15 minutes",
        companyName: candidate.organization?.name,
        companyLogoUrl: emailLogoUrl(candidate.organization),
      });
      if (!result?.success) {
        deliveryFailed = true;
        console.warn("[ResendVerification] Email dispatch failed:", result?.error || "unknown provider error");
      }
    } catch (err) {
      deliveryFailed = true;
      console.warn("[ResendVerification] Email dispatch failed:", err.message);
    }
  }

  if (deliveryFailed) {
    const err = new Error("Verification email delivery failed. Please try again in a moment.");
    err.statusCode = 502;
    err.code = "VERIFICATION_EMAIL_FAILED";
    throw err;
  }

  return { success: true, message: genericMessage };
};

const login = async (email, password, client = null, employeeCode = null, phone = null, organizationId = null) => {
  // Mobile clients may send employeeCode when the identifier has no '@'.
  const identifier = email ? String(email).trim() : "";
  const cleanEmail = identifier.includes("@") ? identifier.toLowerCase() : "";
  const cleanCode = employeeCode
    ? String(employeeCode).trim()
    : identifier && !identifier.includes("@")
      ? identifier
      : "";
  const cleanPhone = phone ? normalizePhoneIdentifier(phone) : "";

  const loginInclude = {
    organization: organizationWithSubscription,
    employee: {
      include: {
        branch: true,
        shift: true,
        department: true,
      },
    },
  };

  const identityWhere = cleanEmail
    ? emailIdentityWhere(cleanEmail)
    : cleanPhone
      ? phoneIdentityWhere(cleanPhone)
      : cleanCode
        ? { employee: { employeeCode: { equals: cleanCode, mode: "insensitive" }, deletedAt: null } }
        : { id: "__never__" };
  if (organizationId) identityWhere.organizationId = organizationId;

  const candidates = await prisma.user.findMany({
    omit: WITH_SECRETS,
    where: identityWhere,
    include: loginInclude,
  });

  // Comparisons run on the bounded worker pool so a login spike cannot block the
  // event loop; overload surfaces as a retryable 503 (see utils/passwordVerifier).
  const verdicts = await Promise.all(
    candidates.map((candidate) => verifyPassword(password, candidate.passwordHash)),
  );
  const matches = candidates.filter((_, index) => verdicts[index]);

  if (matches.length === 0) {
    const error = new Error("Invalid email or password");
    error.statusCode = 401;
    error.code = "INVALID_CREDENTIALS";
    throw error;
  }
  if (matches.length > 1) {
    const error = new Error(
      "This login matches more than one workspace. Select the workspace you want to open."
    );
    error.statusCode = 409;
    error.code = "MULTIPLE_WORKSPACES";
    error.workspaces = matches
      .map((candidate) => ({
        id: candidate.organizationId,
        name: candidate.organization?.name || "Workspace",
      }))
      .filter((workspace, index, all) => all.findIndex((item) => item.id === workspace.id) === index);
    throw error;
  }

  const user = matches[0];

  if (user.isActive === false) {
    const error = new Error("This account has been deactivated. Contact your administrator.");
    error.statusCode = 403;
    throw error;
  }

  if (!user.emailVerifiedAt) {
    const error = new Error("Please verify your email address before logging in. Check your inbox for the verification code.");
    error.statusCode = 403;
    error.code = "EMAIL_NOT_VERIFIED";
    throw error;
  }

  if (user.organization?.deletedAt) {
    const error = new Error("This organization is no longer active.");
    error.statusCode = 403;
    throw error;
  }

  if (user.employee?.deletedAt) {
    const error = new Error("This employee profile has been removed. Contact your administrator.");
    error.statusCode = 403;
    throw error;
  }

  if (user.twoFactorEnabledAt) {
    // Password is right, but a second factor must be verified before issuing a session.
    return {
      twoFactorRequired: true,
      challengeToken: generateTwoFactorChallengeToken({ userId: user.id, organizationId: user.organizationId, role: user.role }),
      user: presentAuthUser(user),
      message: "This account uses two-step verification. Sign in with your email and password, then enter your authenticator code.",
    };
  }

  const tokenPayload = {
    userId: user.id,
    organizationId: user.organizationId,
    role: user.role,
  };

  const accessToken = generateAccessToken(tokenPayload);
  const refreshToken = await issueRefreshToken(user.id, tokenPayload);

  // lastLoginAt is informational. Writing it on every sign-in turns a login
  // spike into a spike of row updates, so refresh it at most every few minutes.
  const lastLogin = user.lastLoginAt ? new Date(user.lastLoginAt).getTime() : 0;
  if (Date.now() - lastLogin > LAST_LOGIN_REFRESH_MS) {
    prisma.user
      .update({
        where: { id: user.id },
        data: { lastLoginAt: new Date() },
      })
      .catch((err) => console.warn("[Auth] Failed to update lastLoginAt:", err.message));
  }

  return {
    accessToken,
    token: accessToken,
    refreshToken,
    user: presentAuthUser(user),
  };
};

const beginTwoFactorSetup = async (userId) => {
  const user = await prisma.user.findUnique({ where: { id: userId }, omit: WITH_SECRETS });
  if (!user) throw new Error("User not found");
  const secret = generateSecret();
  await prisma.user.update({
    where: { id: userId },
    data: { twoFactorSecret: encryptSecret(secret), twoFactorEnabledAt: null, twoFactorLastStep: null, twoFactorBackupCodes: [] },
  });
  return { secret, otpauthUrl: otpauthUrl({ issuer: "Clocked", account: user.email, secret }) };
};

const confirmTwoFactorSetup = async (userId, code) => {
  const user = await prisma.user.findUnique({ where: { id: userId }, omit: WITH_SECRETS });
  if (!user?.twoFactorSecret) throw new Error("Two-step verification setup has not been started");
  const secret = decryptSecret(user.twoFactorSecret);
  const step = verifyTotp(secret, code, { afterStep: user.twoFactorLastStep });
  if (step === null) {
    const error = new Error("That authenticator code is invalid or has expired.");
    error.statusCode = 400;
    throw error;
  }
  const backupCodes = generateBackupCodes();
  await prisma.user.update({
    where: { id: userId },
    // Do not consume the setup code for the first login. Authenticator apps
    // keep the same code for 30 seconds, so logging out immediately after
    // setup must still allow that current code. Login replay protection starts
    // after the first successful 2FA login.
    data: { twoFactorEnabledAt: new Date(), twoFactorLastStep: null, twoFactorBackupCodes: backupCodes.map(hashBackupCode) },
  });
  return { enabled: true, backupCodes };
};

const disableTwoFactor = async (userId, code) => {
  const user = await prisma.user.findUnique({ where: { id: userId }, omit: WITH_SECRETS, include: { organization: { select: { requireAdminTwoFactor: true } } } });
  if (!user?.twoFactorEnabledAt || !user.twoFactorSecret) throw new Error("Two-step verification is not enabled");
  if (user.role === "COMPANY_ADMIN" && user.organization?.requireAdminTwoFactor) {
    const error = new Error("Your workspace requires two-step verification for admins, so it cannot be turned off.");
    error.statusCode = 403;
    throw error;
  }
  const step = verifyTotp(decryptSecret(user.twoFactorSecret), code, { afterStep: user.twoFactorLastStep });
  if (step === null) {
    const error = new Error("That authenticator code is invalid or has expired.");
    error.statusCode = 400;
    throw error;
  }
  await prisma.user.update({ where: { id: userId }, data: { twoFactorSecret: null, twoFactorEnabledAt: null, twoFactorLastStep: null, twoFactorBackupCodes: [] } });
  return { enabled: false };
};

const verifyTwoFactorLogin = async (challengeToken, code) => {
  let challenge;
  try { challenge = verifyTwoFactorChallengeToken(challengeToken); } catch {
    const error = new Error("This two-step verification request has expired. Please sign in again.");
    error.statusCode = 401;
    error.code = "TWO_FACTOR_CHALLENGE_EXPIRED";
    throw error;
  }
  const user = await prisma.user.findUnique({
    where: { id: challenge.userId },
    omit: WITH_SECRETS,
    include: { organization: organizationWithSubscription, employee: { include: { branch: true, shift: true, department: true } } },
  });
  if (!user?.twoFactorEnabledAt || !user.twoFactorSecret) throw new Error("Two-step verification is not enabled for this account");
  // The account can change between the first step and this one.
  if (user.isActive === false || user.organization?.deletedAt || user.employee?.deletedAt) {
    const error = new Error("This account can no longer sign in. Contact your administrator.");
    error.statusCode = 403;
    throw error;
  }
  const secret = decryptSecret(user.twoFactorSecret);
  let step = verifyTotp(secret, code, { afterStep: user.twoFactorLastStep });
  let backupCodes = user.twoFactorBackupCodes || [];
  let usedBackupIndex = -1;
  if (step === null) {
    const hash = hashBackupCode(code);
    usedBackupIndex = backupCodes.indexOf(hash);
    if (usedBackupIndex < 0) {
      const error = new Error("The authenticator or backup code is invalid.");
      error.statusCode = 401;
      error.code = "TWO_FACTOR_INVALID";
      throw error;
    }
  }
  if (usedBackupIndex >= 0) backupCodes = backupCodes.filter((_, index) => index !== usedBackupIndex);
  await prisma.user.update({ where: { id: user.id }, data: { ...(step !== null ? { twoFactorLastStep: step } : {}), twoFactorBackupCodes: backupCodes } });
  const tokenPayload = { userId: user.id, organizationId: user.organizationId, role: user.role };
  const accessToken = generateAccessToken(tokenPayload);
  const refreshToken = await issueRefreshToken(user.id, tokenPayload);
  return { accessToken, token: accessToken, refreshToken, user: presentAuthUser(user) };
};


const refreshAccessToken = async (refreshToken) => {
  if (!refreshToken) throw new Error("Refresh token is required");

  let decoded;
  try {
    decoded = verifyRefreshToken(refreshToken);
  } catch (err) {
    throw new Error("Invalid or expired refresh token");
  }

  if (!decoded?.userId) throw new Error("Invalid token payload");

  // Validate token exists in DB (not revoked via logout)
  const storedToken = await prisma.refreshToken.findUnique({
    where: { token: hashRefreshToken(refreshToken) },
  });
  if (!storedToken) throw new Error("Refresh token has been revoked. Please log in again.");
  if (storedToken.userId !== decoded.userId) {
    throw new Error("Refresh token does not belong to this user. Please log in again.");
  }
  const user = await prisma.user.findUnique({
    where: { id: decoded.userId },
    include: {
      organization: organizationWithSubscription,
      employee: {
        include: {
          branch: true,
          shift: true,
          department: true,
        },
      },
    },
  });

  if (!user) {
    throw new Error("User no longer exists");
  }
  const sessionMaxAgeMs = getSessionMaxAgeMs(user.role || decoded.role);
  const sessionStartedAt = Number(decoded.sessionStartedAt) || storedToken.createdAt.getTime();
  if (Number.isFinite(sessionStartedAt) && Date.now() - sessionStartedAt >= sessionMaxAgeMs) {
    await prisma.refreshToken.deleteMany({ where: { token: hashRefreshToken(refreshToken) } });
    const error = new Error(getSessionExpiryMessage(user.role || decoded.role));
    error.statusCode = 401;
    error.code = "SESSION_EXPIRED";
    throw error;
  }

  if (storedToken.expiresAt < new Date()) {
    await prisma.refreshToken.delete({ where: { token: hashRefreshToken(refreshToken) } });
    throw new Error("Refresh token has expired. Please log in again.");
  }
  if (user.isActive === false) {
    const error = new Error("This account has been deactivated.");
    error.statusCode = 403;
    throw error;
  }
  if (user.organization?.deletedAt) {
    const error = new Error("This organization is no longer active.");
    error.statusCode = 403;
    throw error;
  }
  if (user.employee?.deletedAt) {
    const error = new Error("This employee record is no longer active.");
    error.statusCode = 403;
    throw error;
  }

  const tokenPayload = {
    userId: user.id,
    organizationId: user.organizationId,
    role: user.role,
  };

  const newAccessToken = generateAccessToken(tokenPayload);

  // Rotate the refresh token while preserving the original login timestamp.
  const sessionPayload = { ...tokenPayload, sessionStartedAt: decoded.sessionStartedAt };
  const newRefreshToken = generateRefreshToken(sessionPayload);
  const refreshExpiresAt = new Date(Date.now() + (Number.isFinite(getSessionMaxAgeMs(user.role)) ? getSessionMaxAgeMs(user.role) : 100 * 365 * 24 * 60 * 60 * 1000));
  await prisma.$transaction([
    prisma.refreshToken.delete({ where: { token: hashRefreshToken(refreshToken) } }),
    prisma.refreshToken.create({
      data: { userId: user.id, token: hashRefreshToken(newRefreshToken), expiresAt: refreshExpiresAt },
    }),
  ]);

  return {
    accessToken: newAccessToken,
    token: newAccessToken,
    refreshToken: newRefreshToken,
    user: presentAuthUser(user),
  };
};

const getMe = async (userId) => {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: {
      organization: organizationWithSubscription,
      employee: {
        include: {
          branch: true,
          shift: true,
          department: true,
        },
      },
    },
  });

  if (!user) {
    throw new Error("User not found");
  }

  return presentAuthUser(user);
};

const logout = async (refreshToken) => {
  if (refreshToken) {
    try {
      await prisma.refreshToken.deleteMany({ where: { token: hashRefreshToken(refreshToken) } });
    } catch (_) { /* ignore if not found */ }
  }
  return { success: true };
};

const getSubscriptionPlans = () => billingService.getPlanCatalog();

/**
 * Activate a plan by verifying the unlock code entered by the admin.
 * Marks the organization as unlocked (planLocked = false).
 */
const activatePlan = async (organizationId, enteredCode) => {
  if (!enteredCode || !enteredCode.trim()) {
    const err = new Error("Unlock code is required.");
    err.statusCode = 400;
    throw err;
  }

  const org = await prisma.organization.findUnique({ where: { id: organizationId } });
  if (!org) {
    const err = new Error("Organization not found.");
    err.statusCode = 404;
    throw err;
  }

  if (!org.planLocked) {
    return { success: true, message: "Plan is already activated.", alreadyActive: true };
  }

  let isValid = false;
  if (org.unlockCode) {
    try {
      isValid = await bcrypt.compare(enteredCode.trim(), org.unlockCode);
    } catch {
      isValid = false;
    }
  }

  if (!isValid) {
    const err = new Error("Incorrect unlock code. Check the activation email sent to your workspace owner.");
    err.statusCode = 400;
    throw err;
  }

  await prisma.organization.update({
    where: { id: organizationId },
    data: {
      planLocked: false,
      unlockCodeUsedAt: new Date(),
      planActivatedAt: new Date(),
    },
  });

  return { success: true, message: "🎉 Plan activated successfully! Your dashboard is now fully unlocked." };
};

/**
 * Direct plan grant. Company admins must use /billing/checkout.
 * Only a platform SUPER_ADMIN may activate a paid plan without a payment record.
 */
const upgradePlan = async (organizationId, newPlan, billingCycle = "MONTHLY", actor = {}) => {
  const actorRole = actor.actorRole || actor.role;
  const chosenPlanKey = (newPlan || "PROFESSIONAL").toUpperCase();
  if (isPaidPlan(chosenPlanKey) && actorRole !== "SUPER_ADMIN") {
    const err = new Error(
      "Paid plans are activated only after verified payment. Use POST /billing/checkout.",
    );
    err.statusCode = 403;
    throw err;
  }

  const planMeta = PLAN_CONFIGS[chosenPlanKey] || PLAN_CONFIGS.FREE_TRIAL;
  const cycle = (billingCycle || "MONTHLY").toUpperCase() === "ANNUAL" ? "ANNUAL" : "MONTHLY";
  const now = new Date();
  const currentPeriodEnd =
    planMeta.plan === "FREE_TRIAL"
      ? new Date(now.getTime() + (planMeta.trialDays || 14) * 24 * 60 * 60 * 1000)
      : addBillingPeriod(now, cycle);
  const calculatedPrice = cycle === "ANNUAL" ? planMeta.price * 10 : planMeta.price;

  await auditService.logAction({
    organizationId,
    userId: actor.actorUserId || actor.id || null,
    action: "GRANT",
    entity: "SUBSCRIPTION",
    entityId: organizationId,
    details: { plan: planMeta.plan, billingCycle: cycle, actorRole },
  });

  const org = await prisma.organization.update({
    where: { id: organizationId },
    data: {
      subscriptionPlan: planMeta.plan,
      subscriptionStatus: "ACTIVE",
      planLocked: false,
      subscriptionExpiresAt: currentPeriodEnd,
      maxEmployees: planMeta.maxEmployees,
      planActivatedAt: now,
    },
    include: { subscription: true },
  });

  if (org.subscription) {
    await prisma.subscription.update({
      where: { id: org.subscription.id },
      data: {
        plan: planMeta.plan,
        status: "ACTIVE",
        billingCycle: cycle,
        price: calculatedPrice,
        maxEmployees: planMeta.maxEmployees,
        maxBranches: planMeta.maxBranches,
        hasGeofence: planMeta.hasGeofence,
        hasPayroll: planMeta.hasPayroll,
        hasShiftPlanner: planMeta.hasShiftPlanner,
        hasApiAccess: planMeta.hasApiAccess,
        currentPeriodEnd,
      },
    });
  } else {
    await prisma.subscription.create({
      data: {
        organizationId,
        plan: planMeta.plan,
        status: "ACTIVE",
        billingCycle: cycle,
        price: calculatedPrice,
        maxEmployees: planMeta.maxEmployees,
        maxBranches: planMeta.maxBranches,
        hasGeofence: planMeta.hasGeofence,
        hasPayroll: planMeta.hasPayroll,
        hasShiftPlanner: planMeta.hasShiftPlanner,
        hasApiAccess: planMeta.hasApiAccess,
        currentPeriodEnd,
      },
    });
  }

  return {
    success: true,
    message: `Subscription successfully upgraded to ${planMeta.plan}!`,
    organization: org,
  };
};

/**
 * Change user password — used for forced first-login password reset.
 * Clears mustChangePassword flag after successful change.
 */
const changePassword = async (userId, currentPassword, newPassword) => {
  if (!newPassword || newPassword.length < 8) {
    const err = new Error("New password must be at least 8 characters.");
    err.statusCode = 400;
    throw err;
  }

  const user = await prisma.user.findUnique({ omit: WITH_SECRETS, where: { id: userId } });
  if (!user) {
    const err = new Error("User not found.");
    err.statusCode = 404;
    throw err;
  }

  // Verify current password (skip check if mustChangePassword and currentPassword not needed)
  if (currentPassword) {
    const valid = await bcrypt.compare(currentPassword, user.passwordHash);
    if (!valid) {
      const err = new Error("Current password is incorrect.");
      err.statusCode = 400;
      throw err;
    }
  }

  const salt = await bcrypt.genSalt(10);
  const newHash = await bcrypt.hash(newPassword, salt);

  await prisma.user.update({
    where: { id: userId },
    data: {
      passwordHash: newHash,
      mustChangePassword: false, // clear the forced-reset flag
    },
  });

  return { success: true, message: "Password changed successfully. Please log in with your new password." };
};

/**
 * Initiates forgot password flow:
 * 1. Checks if user exists by email
 * 2. Generates single-use JWT with passwordHash version
 * 3. Dispatches branded email with reset link
 */
const forgotPassword = async (email) => {
  if (!email || !email.trim()) {
    const err = new Error("Corporate email address is required.");
    err.statusCode = 400;
    throw err;
  }

  const normalizedEmail = email.toLowerCase().trim();
  const users = await prisma.user.findMany({
    omit: WITH_SECRETS,
    where: { ...emailIdentityWhere(normalizedEmail), isActive: true },
    include: { employee: true, organization: organizationWithSubscription },
  });

  // Always return identical success message to prevent user enumeration attacks
  const genericMessage =
    "If that corporate email address is registered in Clocked, you will receive password reset instructions shortly.";

  if (!users.length) {
    return {
      success: true,
      message: genericMessage,
    };
  }

  const frontendUrl = (process.env.FRONTEND_URL || "http://localhost:3000").replace(/\/+$/, "");
  const resetUrls = [];
  let lastEmailResult = null;

  for (const user of users) {
    const resetToken = generatePasswordResetToken({
      userId: user.id,
      email: user.email,
      type: "PASSWORD_RESET",
      v: user.passwordHash.slice(-10),
    });
    const resetUrl = `${frontendUrl}/reset-password?token=${encodeURIComponent(resetToken)}`;
    const userName = user.employee
      ? `${user.employee.firstName} ${user.employee.lastName || ""}`.trim()
      : user.email.split("@")[0];

    // normalizedEmail matched either the office or the personal address, so the link goes to the one asked for.
    lastEmailResult = await emailService.sendPasswordResetEmail(normalizedEmail, userName, {
      resetUrl,
      expiresIn: "60 minutes",
      companyName: user.organization?.name,
      companyLogoUrl: emailLogoUrl(user.organization),
    });
    resetUrls.push(resetUrl);
  }

  return {
    success: true,
    message: genericMessage,
    // Returning the link would let anyone reset any account, so it is only ever
    // done for local development, outside production, with an explicit opt-in.
    ...(process.env.NODE_ENV !== "production" && process.env.EXPOSE_RESET_LINKS === "true"
      ? { resetUrl: resetUrls[0], resetUrls, simulated: lastEmailResult?.simulated || false }
      : {}),
  };
};

/** Platform support flow: send a reset link only to the selected workspace admin. */
const sendAdminPasswordReset = async (organizationId, userId) => {
  const user = await prisma.user.findFirst({
    where: { id: userId, organizationId, role: "COMPANY_ADMIN", isActive: true },
    omit: WITH_SECRETS,
    include: { employee: true, organization: organizationWithSubscription },
  });
  if (!user) {
    const error = new Error("Active company admin not found for this workspace.");
    error.statusCode = 404;
    throw error;
  }

  const resetToken = generatePasswordResetToken({
    userId: user.id,
    email: user.email,
    type: "PASSWORD_RESET",
    v: user.passwordHash.slice(-10),
  });
  const frontendUrl = (process.env.FRONTEND_URL || "http://localhost:3000").replace(/\/+$/, "");
  const resetUrl = `${frontendUrl}/reset-password?token=${encodeURIComponent(resetToken)}`;
  const userName = user.employee
    ? `${user.employee.firstName} ${user.employee.lastName || ""}`.trim()
    : user.email.split("@")[0];

  const delivery = await emailService.sendPasswordResetEmail(user.email, userName, {
    resetUrl,
    expiresIn: "60 minutes",
    companyName: user.organization?.name,
    companyLogoUrl: emailLogoUrl(user.organization),
  });
  return { success: true, email: user.email, delivered: delivery?.success !== false };
};

/**
 * Completes password reset:
 * 1. Validates and decodes resetToken
 * 2. Verifies user exists and token has not been reused
 * 3. Hashes new password and updates DB
 * 4. Revokes active refresh tokens to terminate existing sessions
 */
const resetPassword = async (token, newPassword) => {
  if (!token) {
    const err = new Error("Password reset token is missing or invalid.");
    err.statusCode = 400;
    throw err;
  }

  if (!newPassword || newPassword.length < 8) {
    const err = new Error("New password must be at least 8 characters long.");
    err.statusCode = 400;
    throw err;
  }

  let decoded;
  try {
    decoded = verifyPasswordResetToken(token);
  } catch (err) {
    const error = new Error("The password reset link is invalid or has expired. Please request a new one.");
    error.statusCode = 400;
    throw error;
  }

  if (decoded.type !== "PASSWORD_RESET" || !decoded.userId || !decoded.v) {
    const error = new Error("Malformed password reset token.");
    error.statusCode = 400;
    throw error;
  }

  const user = await prisma.user.findUnique({
    omit: WITH_SECRETS,
    where: { id: decoded.userId },
  });

  if (!user) {
    const error = new Error("User associated with this reset request no longer exists.");
    error.statusCode = 404;
    throw error;
  }

  // Token freshness check: ensures token has not already been used to change password
  if (user.passwordHash.slice(-10) !== decoded.v) {
    const error = new Error(
      "This password reset link has already been used. Please submit a new forgot password request."
    );
    error.statusCode = 400;
    throw error;
  }

  const salt = await bcrypt.genSalt(10);
  const newHash = await bcrypt.hash(newPassword, salt);

  await prisma.user.update({
    where: { id: user.id },
    data: {
      passwordHash: newHash,
      mustChangePassword: false,
    },
  });

  // Revoke all existing refresh tokens for security
  await prisma.refreshToken.deleteMany({
    where: { userId: user.id },
  });

  return {
    success: true,
    message: "Password reset successful! You can now log in with your new password.",
  };
};

const loginWithGoogle = async (idToken, client = null) => {
  if (!idToken) {
    const error = new Error("Google idToken is required");
    error.statusCode = 400;
    throw error;
  }
  const expectedAud = (process.env.GOOGLE_CLIENT_ID || "").trim();
  if (!expectedAud) {
    const error = new Error("Google sign-in is not configured.");
    error.statusCode = 503;
    throw error;
  }
  const res = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`);
  const profile = await res.json();
  if (!profile.email || (profile.email_verified !== "true" && profile.email_verified !== true)) {
    const error = new Error("Google token is invalid or email is not verified");
    error.statusCode = 401;
    throw error;
  }
  if (profile.aud !== expectedAud) {
    const error = new Error("Google token audience is invalid.");
    error.statusCode = 401;
    throw error;
  }
  const cleanEmail = String(profile.email).trim().toLowerCase();
  const users = await prisma.user.findMany({
    where: emailIdentityWhere(cleanEmail),
    include: {
      organization: organizationWithSubscription,
      employee: { include: { branch: true, shift: true, department: true } },
    },
  });
  if (users.length === 0) {
    const error = new Error("No Clocked account uses this Google email. Register or ask HR to invite you first.");
    error.statusCode = 404;
    throw error;
  }
  if (users.length > 1) {
    const error = new Error("This Google email matches more than one workspace. Sign in with email and password.");
    error.statusCode = 409;
    throw error;
  }
  const user = users[0];
  if (user.isActive === false) {
    const error = new Error("This account has been deactivated.");
    error.statusCode = 403;
    throw error;
  }
  if (client === "web" && user.role === "EMPLOYEE") {
    const error = new Error("Web access is for admins and managers. Use the mobile app.");
    error.statusCode = 403;
    throw error;
  }
  if (user.organization?.deletedAt) {
    const error = new Error("This organization is no longer active.");
    error.statusCode = 403;
    throw error;
  }
  if (user.employee?.deletedAt) {
    const error = new Error("This employee profile has been removed. Contact your administrator.");
    error.statusCode = 403;
    throw error;
  }
  if (profile.sub && !user.googleSub) {
    await prisma.user.update({ where: { id: user.id }, data: { googleSub: profile.sub } });
  }
  // Google already proved this address is real and reachable, so it satisfies
  // our own signup verification requirement too.
  if (!user.emailVerifiedAt) {
    user.emailVerifiedAt = new Date();
    await prisma.user.update({ where: { id: user.id }, data: { emailVerifiedAt: user.emailVerifiedAt } });
  }
  const tokenPayload = { userId: user.id, organizationId: user.organizationId, role: user.role };
  // A Google identity is one factor. Accounts with two-step verification get a
  // challenge, like password and SSO sign-in, and no session yet.
  if (user.twoFactorEnabledAt) {
    return {
      twoFactorRequired: true,
      challengeToken: generateTwoFactorChallengeToken(tokenPayload),
      user: presentAuthUser(user),
      message: "Enter the code from your authenticator app to finish signing in.",
    };
  }
  const accessToken = generateAccessToken(tokenPayload);
  const refreshToken = await issueRefreshToken(user.id, tokenPayload);
  await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
  return {
    accessToken,
    token: accessToken,
    refreshToken,
    user: presentAuthUser(user),
  };
};

module.exports = {
  register,
  verifyEmail,
  resendVerificationCode,
  login,
  loginWithGoogle,
  refreshAccessToken,
  logout,
  getMe,
  getSubscriptionPlans,
  activatePlan,
  upgradePlan,
  changePassword,
  forgotPassword,
  sendAdminPasswordReset,
  resetPassword,
  beginTwoFactorSetup,
  confirmTwoFactorSetup,
  disableTwoFactor,
  verifyTwoFactorLogin,
  SUBSCRIPTION_PLANS,
  PLAN_CONFIGS,
  issueRefreshToken,
};
