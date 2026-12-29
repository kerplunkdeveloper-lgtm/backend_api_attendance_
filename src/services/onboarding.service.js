const crypto = require("crypto");
const { emailLogoUrl } = require("../utils/emailAssets");
const bcrypt = require("bcryptjs");
const prisma = require("../config/database");
const { resolveOfferTemplate } = require("../utils/offerLetterTemplate");
const { validateIdentityFields, parsePastDate } = require("../utils/employeeValidation");
const { uploadImage, uploadBuffer, signedDeliveryUrl, isSensitiveDocumentType } = require("../config/cloudinary");
const { uploadBuffer: uploadS3Buffer, getDownloadUrl, deleteObject: deleteS3Object } = require("../config/s3");
const emailService = require("./email.service");
const { generateTempPassword, resolveAssignableRole } = require("../utils/password");
const { resolveAvatarUrl } = require("../utils/avatar");
const { assertSeatAvailable } = require("./entitlement.service");
const { normalizeIndianPhone } = require("../utils/phone");
const { getNextEmployeeCode } = require("../utils/employeeCode");
const { releaseDeletedEmployeeEmail } = require("../utils/releaseDeletedAccountEmail");
const { assertStorageAvailable, addStorageObject } = require("./storage-quota.service");
const { generateOfferLetterPdf } = require("./offer-letter-pdf.service");
const employeeDocumentService = require("./employee-document.service");
const announcementService = require("./announcement.service");
const { presentEmployeeImage } = require("../utils/privateMediaUrls");
const emailDeliveryError = require("../utils/emailDeliveryError");
const { offerWorkingHours } = require("../utils/offerWorkingHours");

const withoutCandidateAvatarKey = (candidate) => {
  if (!candidate) return candidate;
  const safeCandidate = { ...candidate };
  delete safeCandidate.avatarStorageKey;
   
  if (safeCandidate.offerLetterData && typeof safeCandidate.offerLetterData === "object") {
    const { template, ...offer } = safeCandidate.offerLetterData;
    safeCandidate.offerLetterData = offer;
  }
  return safeCandidate;
};

 
const ONBOARDING_DOCUMENT_TYPE_ALIASES = {
  AADHAAR: "GOVT_ID",
  PAN: "TAX_ID",
  EXPERIENCE_LETTER: "PREVIOUS_EXPERIENCE",
  RELIEVING_LETTER: "PREVIOUS_EXPERIENCE",
};

// HR notes written during review must not drop the marker that links a rehire to the earlier exit.
const keepRehireMarker = (current, incoming) => {
  const next = String(incoming || "").trim();
  if (!next) return current;
  const marker = /\[rehire:[0-9a-f-]+\]/i.exec(current || "")?.[0];
  return marker && !next.includes(marker) ? `${next} ${marker}` : next;
};

const PORTAL_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const CLOSED_PORTAL_STATUSES = new Set(["ACTIVATED", "REJECTED", "OFFER_REJECTED", "NO_SHOW"]);

// Keep all joining dates date-only. Constructing a Date from a locale string
// causes the same candidate to appear one day early/late in some timezones.
const parseJoiningDate = (value) => {
  if (!value) return null;
  const raw = String(value).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const [year, month, day] = raw.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return date;
};

const joiningDateError = () => Object.assign(new Error("Joining date must be a valid date in YYYY-MM-DD format"), { statusCode: 400 });

// Older candidates stored annual CTC in proposedSalary. New invitations store
// the HR-entered monthly gross amount separately, without changing old records.
const candidateGrossMonthly = (candidate) => {
  if (candidate?.proposedGrossMonthly != null) {
    const monthly = Number(candidate.proposedGrossMonthly);
    return Number.isFinite(monthly) && monthly > 0 ? monthly : null;
  }
  if (candidate?.proposedSalary != null) {
    const legacyAnnual = Number(candidate.proposedSalary);
    return Number.isFinite(legacyAnnual) && legacyAnnual > 0 ? legacyAnnual / 12 : null;
  }
  return null;
};

const requireCandidateGrossMonthly = (candidate) => {
  const monthly = candidateGrossMonthly(candidate);
  if (monthly == null) {
    throw Object.assign(new Error("Enter a valid gross monthly salary before generating the offer or activating this employee."), { statusCode: 400 });
  }
  return monthly;
};

const assertPortalCandidate = (candidate, { allowClosedReadOnly = false } = {}) => {
  if (!candidate) {
    const error = new Error("Invalid or expired onboarding invitation link");
    error.statusCode = 404;
    throw error;
  }
  if (candidate.revokedAt) {
    const error = new Error("This onboarding invitation has been revoked");
    error.statusCode = 403;
    throw error;
  }
  const expiresAt = candidate.expiresAt
    ? new Date(candidate.expiresAt)
    : candidate.createdAt
      ? new Date(new Date(candidate.createdAt).getTime() + PORTAL_TTL_MS)
      : new Date(0);
  if (expiresAt.getTime() < Date.now()) {
    const error = new Error("This onboarding invitation has expired");
    error.statusCode = 410;
    throw error;
  }
  if (!allowClosedReadOnly && CLOSED_PORTAL_STATUSES.has(candidate.status)) {
    const error = new Error("This onboarding invitation is no longer active");
    error.statusCode = 410;
    throw error;
  }
  return candidate;
};

class OnboardingService {
  async storeOfferLetterOnEmployee(organizationId, employeeId, offerLetterData, organization) {
    if (!employeeId || !offerLetterData) return null;
    const existing = await prisma.employeeDocument.findFirst({
      where: { organizationId, employeeId, documentType: "OFFER_LETTER", title: `Offer Letter - ${offerLetterData.referenceNo}` },
    });
    if (existing) return existing;

    const pdf = await generateOfferLetterPdf({
      offer: offerLetterData,
      companyName: organization?.name,
      companyLogoUrl: emailLogoUrl(organization),
    });
    return employeeDocumentService.uploadEmployeeDocument(
      organizationId,
      employeeId,
      {
        documentType: "OFFER_LETTER",
        title: `Offer Letter - ${offerLetterData.referenceNo}`,
        fileName: `Offer_Letter_${String(offerLetterData.candidateName || "Employee").replace(/[^a-z0-9]+/gi, "_")}.pdf`,
        mimeType: "application/pdf",
      },
      pdf,
      { id: "system", role: "COMPANY_ADMIN" },
    );
  }

  async getDocumentContent(document, organizationId) {
    if (!document) throw Object.assign(new Error("Document not found"), { statusCode: 404 });
    if (document.storageProvider === "s3") {
      if (!document.storageKey) throw Object.assign(new Error("Document storage key is missing"), { statusCode: 500 });
      const file = await require("../config/s3").getFileContent(document.storageKey, organizationId);
      return { ...file, fileName: document.fileName };
    }
    if (!document.fileUrl) throw Object.assign(new Error("Document file is missing"), { statusCode: 404 });
    const response = await fetch(signedDeliveryUrl(document.fileUrl));
    if (!response.ok) throw Object.assign(new Error("Document could not be loaded"), { statusCode: 404 });
    return {
      buffer: Buffer.from(await response.arrayBuffer()),
      contentType: document.mimeType || response.headers.get("content-type") || "application/octet-stream",
      fileName: document.fileName,
    };
  }

  async getPortalDocumentContent(token, documentId) {
    const candidate = await prisma.onboardingCandidate.findUnique({
      where: { token },
      include: { documents: { where: { id: documentId } } },
    });
    const live = assertPortalCandidate(candidate, { allowClosedReadOnly: true });
    return this.getDocumentContent(live.documents?.[0], live.organizationId);
  }

  async getCandidateDocumentContent(organizationId, candidateId, documentId) {
    const candidate = await prisma.onboardingCandidate.findFirst({
      where: { id: candidateId, organizationId },
      include: { documents: { where: { id: documentId } } },
    });
    if (!candidate) throw Object.assign(new Error("Candidate record not found"), { statusCode: 404 });
    return this.getDocumentContent(candidate.documents?.[0], organizationId);
  }

  /**
   * 1. HR/Admin: Create New Joiner invitation
   */
  async createJoiner(organizationId, hrUserId, data) {
    const {
      firstName,
      lastName,
      email,
      phone,
      designation,
      departmentId,
      branchId,
      shiftId,
      expectedJoinDate: expectedJoinDateRaw,
      joiningDate,
      proposedSalary: legacyProposedSalaryRaw,
      proposedGrossMonthly: proposedGrossMonthlyRaw,
      offeredSalary,
      avatarFile,
    } = data;
    const expectedJoinDate = expectedJoinDateRaw || joiningDate;
    // Legacy callers sent annual CTC as proposedSalary/offeredSalary. Prefer
    // the explicit monthly field and keep old clients compatible.
    const legacyAnnualSalary = legacyProposedSalaryRaw ?? offeredSalary;
    const parsedGrossMonthly = proposedGrossMonthlyRaw != null && proposedGrossMonthlyRaw !== ""
      ? Number(proposedGrossMonthlyRaw)
      : legacyAnnualSalary != null && legacyAnnualSalary !== ""
        ? Number(legacyAnnualSalary) / 12
        : null;
    if (!Number.isFinite(parsedGrossMonthly) || parsedGrossMonthly <= 0 || parsedGrossMonthly > 99999999.99) {
      throw Object.assign(new Error("Enter a gross monthly salary greater than zero."), { statusCode: 400 });
    }

    if (!firstName || !firstName.trim()) {
      const error = new Error("Candidate first name is required");
      error.statusCode = 400;
      throw error;
    }

    if (!email || !email.trim()) {
      const error = new Error("Candidate email is required");
      error.statusCode = 400;
      throw error;
    }

    if (!designation || !designation.trim()) {
      const error = new Error("Candidate designation/title is required");
      error.statusCode = 400;
      throw error;
    }

    if (!expectedJoinDate) {
      const error = new Error("Expected joining date is required");
      error.statusCode = 400;
      throw error;
    }

    const joinDateOnly = parseJoiningDate(expectedJoinDate);
    if (!joinDateOnly) throw joiningDateError();

    const cleanEmail = email.trim().toLowerCase();
    const cleanPhone = normalizeIndianPhone(phone);

    // Check if an active user already exists with this email
    const existingUser = await prisma.user.findUnique({
      where: { organizationId_email: { organizationId, email: cleanEmail } },
    });
    if (existingUser) {
      const released = await releaseDeletedEmployeeEmail(prisma, organizationId, cleanEmail);
      if (!released) {
        const error = new Error(`A user account with email '${cleanEmail}' already exists in this organization`);
        error.statusCode = 400;
        throw error;
      }
    }

    // Check if an onboarding candidate with this email is currently active in the pipeline
    const existingCandidate = await prisma.onboardingCandidate.findFirst({
      where: {
        organizationId,
        email: cleanEmail,
        status: { notIn: ["ACTIVATED", "REJECTED"] },
      },
    });
    if (existingCandidate) {
      const error = new Error(`An active onboarding record for '${cleanEmail}' already exists in pipeline`);
      error.statusCode = 400;
      throw error;
    }

    // Validate branch if provided
    if (branchId) {
      const branch = await prisma.branch.findFirst({
        where: { id: branchId, organizationId },
      });
      if (!branch) {
        const error = new Error("Selected branch was not found in this organization");
        error.statusCode = 404;
        throw error;
      }
    }

    // Validate department if provided
    if (departmentId) {
      const department = await prisma.department.findFirst({
        where: { id: departmentId, organizationId },
      });
      if (!department) {
        const error = new Error("Selected department was not found in this organization");
        error.statusCode = 404;
        throw error;
      }
    }

    // Validate shift if provided
    if (shiftId) {
      const shift = await prisma.shift.findFirst({
        where: { id: shiftId, organizationId },
      });
      if (!shift) {
        const error = new Error("Selected shift was not found in this organization");
        error.statusCode = 404;
        throw error;
      }
    }

    const token = crypto.randomUUID();

    const uploadedAvatar = avatarFile
      ? await require("./avatar.service").uploadAvatarFile({
          file: avatarFile,
          user: { organizationId },
        })
      : null;

    const candidate = await prisma.onboardingCandidate.create({
      data: {
        organizationId,
        token,
        firstName: firstName.trim(),
        lastName: lastName ? lastName.trim() : null,
        email: cleanEmail,
        phone: cleanPhone,
        avatarUrl: typeof uploadedAvatar === "string" ? uploadedAvatar : null,
        avatarStorageKey: uploadedAvatar && typeof uploadedAvatar === "object" ? uploadedAvatar.key : null,
        designation: designation.trim(),
        departmentId: departmentId || null,
        branchId: branchId || null,
        shiftId: shiftId || null,
        expectedJoinDate: joinDateOnly,
        proposedGrossMonthly: parsedGrossMonthly,
        status: "INVITED",
        hrReviewerId: hrUserId || null,
        expiresAt: new Date(Date.now() + PORTAL_TTL_MS),
      },
      include: {
        organization: { select: { id: true, name: true, logoUrl: true, logoStorageKey: true } },
        branch: { select: { id: true, name: true } },
        department: { select: { id: true, name: true } },
      },
    });

    const onboardingUrl = `${process.env.FRONTEND_URL || "http://localhost:3000"}/onboarding/portal/${candidate.token}`;
    const inviteDelivery = await emailService.sendOnboardingInviteEmail(
      candidate.email,
      `${candidate.firstName} ${candidate.lastName || ""}`.trim(),
      { designation: candidate.designation, expectedJoinDate: candidate.expectedJoinDate, onboardingUrl, companyName: candidate.organization?.name, companyLogoUrl: emailLogoUrl(candidate.organization) },
    ).catch((error) => ({ success: false, error: error.message }));

    return {
      candidate: withoutCandidateAvatarKey(candidate),
      onboardingUrl,
      inviteDelivery,
    };
  }

  async resendJoinerInvite(organizationId, candidateId) {
    let candidate = await prisma.onboardingCandidate.findFirst({
      where: { id: candidateId, organizationId },
      include: { organization: { select: { name: true, logoUrl: true, logoStorageKey: true } } },
    });
    if (!candidate) throw Object.assign(new Error("Candidate record not found"), { statusCode: 404 });
    if (candidate.revokedAt) throw Object.assign(new Error("This onboarding invitation has been revoked"), { statusCode: 403 });
    if (CLOSED_PORTAL_STATUSES.has(candidate.status)) {
      throw Object.assign(new Error("This onboarding invitation is no longer active"), { statusCode: 409 });
    }

    const expiresAt = candidate.expiresAt || (candidate.createdAt
      ? new Date(new Date(candidate.createdAt).getTime() + PORTAL_TTL_MS)
      : null);
    if (!expiresAt || expiresAt.getTime() < Date.now()) {
      candidate = await prisma.onboardingCandidate.update({
        where: { id: candidate.id },
        data: {
          token: crypto.randomUUID(),
          expiresAt: new Date(Date.now() + PORTAL_TTL_MS),
        },
        include: { organization: { select: { name: true, logoUrl: true, logoStorageKey: true } } },
      });
    }

    const onboardingUrl = `${process.env.FRONTEND_URL || "http://localhost:3000"}/onboarding/portal/${candidate.token}`;
    const emailDelivery = await emailService.sendOnboardingInviteEmail(
      candidate.email,
      `${candidate.firstName} ${candidate.lastName || ""}`.trim(),
      {
        designation: candidate.designation,
        expectedJoinDate: candidate.expectedJoinDate,
        onboardingUrl,
        companyName: candidate.organization?.name,
        companyLogoUrl: emailLogoUrl(candidate.organization),
      },
    ).catch((error) => ({ success: false, error: error.message }));

    if (!emailDelivery?.success) {
      throw emailDeliveryError(emailDelivery, "Onboarding invitation email could not be sent.");
    }
    return { candidateId: candidate.id, email: candidate.email, onboardingUrl, emailDelivery };
  }

  /**
   * 2. Public Candidate Portal: Retrieve candidate information by token
   */
  async getCandidateByToken(token) {
    if (!token) {
      const error = new Error("Onboarding token is required");
      error.statusCode = 400;
      throw error;
    }

    const candidate = await prisma.onboardingCandidate.findUnique({
      where: { token },
      include: {
        organization: { select: { id: true, name: true, logoUrl: true, logoStorageKey: true } },
        branch: { select: { id: true, name: true, address: true } },
        department: { select: { id: true, name: true } },
        documents: {
          select: {
            id: true,
            documentType: true,
            fileName: true,
            fileUrl: true,
            status: true,
            rejectionReason: true,
            createdAt: true,
            storageProvider: true,
            storageKey: true,
          },
        },
      },
    });

    if (!candidate) {
      const error = new Error("Invalid or expired onboarding invitation link");
      error.statusCode = 404;
      throw error;
    }

    // Activated candidates can still open the original offer link to see the
    // final status. Mutating portal actions remain blocked by the default
    // assertion used by profile, upload, and offer-response endpoints.
    const live = assertPortalCandidate(candidate, { allowClosedReadOnly: true });
    return {
      ...withoutCandidateAvatarKey(live),
      avatarUrl: live.avatarStorageKey
        ? await getDownloadUrl(live.avatarStorageKey, 300, live.organizationId)
        : live.avatarUrl || null,
      organization: live.organization
        ? {
            id: live.organization.id,
            name: live.organization.name,
            logoUrl: live.organization.logoStorageKey
              ? await getDownloadUrl(live.organization.logoStorageKey, 300, live.organizationId)
              : live.organization.logoUrl || null,
          }
        : null,
      documents: await Promise.all((live.documents || []).map(async (doc) => ({
        ...doc,
        fileUrl: doc.storageKey ? await getDownloadUrl(doc.storageKey, 300, live.organizationId) : signedDeliveryUrl(doc.fileUrl, {
          ttlSeconds: 300,
          authenticated: isSensitiveDocumentType(doc.documentType),
        }),
      }))),
    };
  }

  /** Candidate: Upload or replace the profile photo before submitting the profile. */
  async uploadCandidateAvatar(token, file) {
    const candidate = await prisma.onboardingCandidate.findUnique({ where: { token } });
    assertPortalCandidate(candidate);
    if (candidate.status !== "INVITED") {
      const error = new Error("Profile photos can only be changed before submitting your profile.");
      error.statusCode = 400;
      throw error;
    }
    if (!file?.buffer) {
      const error = new Error("Choose a photo before uploading.");
      error.statusCode = 400;
      throw error;
    }

    const uploadedAvatar = await require("./avatar.service").uploadAvatarFile({
      file,
      user: { organizationId: candidate.organizationId },
    });
    await prisma.onboardingCandidate.update({
      where: { id: candidate.id },
      data: {
        avatarUrl: typeof uploadedAvatar === "string" ? uploadedAvatar : null,
        avatarStorageKey: uploadedAvatar && typeof uploadedAvatar === "object" ? uploadedAvatar.key : null,
      },
    });
    return this.getCandidateByToken(token);
  }

  /**
   * 3. Candidate: Submit or update complete profile
   */
  async updateCandidateProfile(token, profileData) {
    const candidate = await prisma.onboardingCandidate.findUnique({
      where: { token },
      include: { documents: { select: { id: true } } },
    });

    assertPortalCandidate(candidate);

    if (candidate.status === "ACTIVATED") {
      const error = new Error("This profile has already been activated and cannot be edited");
      error.statusCode = 400;
      throw error;
    }

    const {
      dateOfBirth,
      gender,
      bloodGroup,
      maritalStatus,
      currentAddress,
      permanentAddress,
      emergencyContactName,
      emergencyContactPhone,
      bankName,
      accountNumber,
      ifscCode,
      panNumber,
      aadhaarNumber,
    } = profileData;

    // These values are copied into the employee record on activation, and later into PF, ESI and bank files.
    const identity = validateIdentityFields({
      panNumber,
      aadhaarNumber,
      bankAccountNumber: accountNumber,
      bankIfsc: ifscCode,
    });
    const birthDate = parsePastDate("Date of birth", dateOfBirth);

    const updateFields = {};
    if (birthDate) updateFields.dateOfBirth = birthDate;
    if (gender !== undefined) updateFields.gender = gender ? String(gender).trim() : null;
    if (bloodGroup !== undefined) updateFields.bloodGroup = bloodGroup ? String(bloodGroup).trim() : null;
    if (maritalStatus !== undefined) updateFields.maritalStatus = maritalStatus ? String(maritalStatus).trim() : null;
    if (currentAddress !== undefined) updateFields.currentAddress = currentAddress ? String(currentAddress).trim() : null;
    if (permanentAddress !== undefined) updateFields.permanentAddress = permanentAddress ? String(permanentAddress).trim() : null;
    if (emergencyContactName !== undefined) updateFields.emergencyContactName = emergencyContactName ? String(emergencyContactName).trim() : null;
    if (emergencyContactPhone !== undefined) updateFields.emergencyContactPhone = emergencyContactPhone ? String(emergencyContactPhone).trim() : null;
    if (bankName !== undefined) updateFields.bankName = bankName ? String(bankName).trim() : null;
    if (identity.bankAccountNumber !== undefined) updateFields.accountNumber = identity.bankAccountNumber;
    if (identity.bankIfsc !== undefined) updateFields.ifscCode = identity.bankIfsc;
    if (identity.panNumber !== undefined) updateFields.panNumber = identity.panNumber;
    if (identity.aadhaarNumber !== undefined) updateFields.aadhaarNumber = identity.aadhaarNumber;

    // Profile first submission. If documents were already uploaded, both halves are in: go to HR review.
    if (candidate.status === "INVITED") {
      updateFields.status = (candidate.documents || []).length > 0 ? "UNDER_HR_REVIEW" : "PROFILE_SUBMITTED";
    }

    return await prisma.onboardingCandidate.update({
      where: { token },
      data: updateFields,
      include: {
        documents: true,
        branch: { select: { id: true, name: true } },
        department: { select: { id: true, name: true } },
      },
    });
  }

  /**
   * 4. Candidate: Upload onboarding document
   */
  async uploadCandidateDocument(token, docData = {}) {
    const candidate = await prisma.onboardingCandidate.findUnique({
      where: { token },
      include: { documents: true },
    });

    assertPortalCandidate(candidate);

    const file = docData.file;
    let { documentType, fileName, fileUrl, fileSize, mimeType } = docData;
    documentType = documentType || file?.documentType;
    const requestedType = documentType ? String(documentType).trim().toUpperCase() : "";
    const cleanType = ONBOARDING_DOCUMENT_TYPE_ALIASES[requestedType] || requestedType;

    if (!documentType || (!file?.buffer && !fileUrl)) {
      const error = new Error("documentType and a file (or fileUrl) are required");
      error.statusCode = 400;
      throw error;
    }

    const validTypes = [
      "GOVT_ID",
      "TAX_ID",
      "DEGREE_CERTIFICATE",
      "PREVIOUS_EXPERIENCE",
      "BANK_PROOF",
      "PHOTO",
      "OTHER",
    ];
    if (!validTypes.includes(cleanType)) {
      const error = new Error(`Invalid documentType. Must be one of: ${validTypes.join(", ")}`);
      error.statusCode = 400;
      throw error;
    }

    const useS3 = String(process.env.STORAGE_PROVIDER || "").toLowerCase() === "s3";
    let storageProvider = "cloudinary";
    let storageKey = null;
    let uploadedS3Key = null;
    if (file?.buffer) {
      await assertStorageAvailable(candidate.organizationId, file.size || file.buffer.length);
      const { assertSniffedType } = require("../middleware/upload.middleware");
      assertSniffedType(file);
      if (useS3) {
        const result = await uploadS3Buffer(file.buffer, { organizationId: candidate.organizationId, folder: "onboarding", contentType: file.mimetype || "application/octet-stream" });
        storageProvider = "s3";
        storageKey = uploadedS3Key = result.key;
        fileUrl = null;
        fileName = fileName || file.originalname || "document";
        fileSize = file.size || result.bytes;
        mimeType = file.mimetype;
      } else {
        const uploadRes = await uploadBuffer(file.buffer, { folder: `workpulse/onboarding/${candidate.organizationId}/${candidate.id}`, resource_type: "auto", type: isSensitiveDocumentType(cleanType) ? "authenticated" : "upload" });
        fileUrl = uploadRes.secure_url;
        storageKey = uploadRes.public_id || null;
        fileName = fileName || file.originalname || "document";
        fileSize = file.size || uploadRes.bytes;
        mimeType = file.mimetype || uploadRes.format;
      }
    }

    if (!documentType || !fileName || (!fileUrl && !storageKey)) {
      const error = new Error("documentType and a file (or fileUrl) are required");
      error.statusCode = 400;
      throw error;
    }

    // Auto-upload to Cloudinary if base64 / data URI
    let finalFileUrl = fileUrl ? String(fileUrl).trim() : null;
    if (!storageKey && typeof finalFileUrl === "string" && finalFileUrl.startsWith("data:")) {
      try {
        if (useS3) {
          const match = finalFileUrl.match(/^data:([^;,]+);base64,(.+)$/i);
          if (!match) throw new Error("Invalid data URI");
          const result = await uploadS3Buffer(Buffer.from(match[2], "base64"), { organizationId: candidate.organizationId, folder: "onboarding", contentType: match[1] });
          storageProvider = "s3";
          storageKey = uploadedS3Key = result.key;
          finalFileUrl = null;
        } else {
        const uploadRes = await uploadImage(finalFileUrl, {
          folder: `workpulse/onboarding/${candidate.id}`,
          resource_type: "auto",
          type: isSensitiveDocumentType(cleanType) ? "authenticated" : "upload",
        });
        if (uploadRes && uploadRes.secure_url) {
          finalFileUrl = uploadRes.secure_url;
        } else {
          const error = new Error("Document upload failed. Please retry.");
          error.statusCode = 503;
          throw error;
        }
        }
      } catch (cloudErr) {
        const error = new Error("Document upload failed. Please retry.");
        error.statusCode = 503;
        throw error;
      }
    } else if (!storageKey && !file?.buffer) {
      if (isSensitiveDocumentType(cleanType)) {
        const error = new Error("Sensitive onboarding documents must be uploaded directly.");
        error.statusCode = 400;
        throw error;
      }
      try {
        const parsed = new URL(finalFileUrl);
        if (parsed.protocol !== "https:" || !/(^|\.)cloudinary\.com$/i.test(parsed.hostname)) {
          throw new Error("untrusted host");
        }
        finalFileUrl = parsed.toString();
      } catch {
        const error = new Error("Document URLs must use HTTPS Cloudinary storage.");
        error.statusCode = 400;
        throw error;
      }
    }

    // Save document
    const document = await prisma.onboardingDocument.create({
      data: {
        candidateId: candidate.id,
        documentType: cleanType,
        fileName: fileName.trim(),
        fileUrl: finalFileUrl,
        fileSize: fileSize ? Number(fileSize) : null,
        mimeType: mimeType ? String(mimeType).trim() : null,
        storageProvider,
        storageKey,
        status: "PENDING",
      },
    }).catch(async (error) => {
      if (uploadedS3Key) await deleteS3Object(uploadedS3Key, candidate.organizationId).catch(() => {});
      throw error;
    });

    if (storageKey && fileSize) {
      await addStorageObject({ organizationId: candidate.organizationId, provider: storageProvider, storageKey, bytes: Number(fileSize), mimeType, purpose: "onboarding" });
    }

    // Advance to HR review only once the profile is in. A document alone must not skip the profile step.
    if (candidate.status === "PROFILE_SUBMITTED") {
      await prisma.onboardingCandidate.update({
        where: { id: candidate.id },
        data: { status: "UNDER_HR_REVIEW" },
      });
    }

    return document;
  }

  /**
   * 5. HR/Admin: List all candidates in pipeline
   */
  async listCandidates(organizationId, filters = {}) {
    const { status, departmentId, branchId, search } = filters;

    const where = { organizationId };

    if (status && status !== "ALL") {
      where.status = status;
    }
    if (departmentId && departmentId !== "ALL") {
      where.departmentId = departmentId;
    }
    if (branchId && branchId !== "ALL") {
      where.branchId = branchId;
    }
    if (search && search.trim()) {
      const term = search.trim();
      where.OR = [
        { firstName: { contains: term, mode: "insensitive" } },
        { lastName: { contains: term, mode: "insensitive" } },
        { email: { contains: term, mode: "insensitive" } },
        { designation: { contains: term, mode: "insensitive" } },
      ];
    }

    const candidates = await prisma.onboardingCandidate.findMany({
      take: 500, // safety cap: a person's own history can grow for years
      where,
      orderBy: { createdAt: "desc" },
      include: {
        branch: { select: { id: true, name: true } },
        department: { select: { id: true, name: true } },
        documents: {
          select: {
            id: true,
            documentType: true,
            status: true,
          },
        },
      },
    });
    return candidates.map(withoutCandidateAvatarKey);
  }

  /**
   * 6. HR/Admin: Get single candidate complete dossier
   */
  async getCandidateDetails(organizationId, candidateId) {
    const candidate = await prisma.onboardingCandidate.findFirst({
      where: { id: candidateId, organizationId },
      include: {
        organization: { select: { id: true, name: true } },
        branch: { select: { id: true, name: true, address: true } },
        department: { select: { id: true, name: true } },
        documents: { orderBy: { createdAt: "asc" } },
      },
    });

    if (!candidate) {
      const error = new Error("Candidate record not found");
      error.statusCode = 404;
      throw error;
    }

    // Aadhaar, PAN and bank files are stored privately, so their raw URL is refused. Hand out signed ones.
    return {
      ...withoutCandidateAvatarKey(candidate),
      documents: await Promise.all((candidate.documents || []).map(async (doc) => ({ ...doc, fileUrl: doc.storageKey ? await getDownloadUrl(doc.storageKey, 300, candidate.organizationId) : signedDeliveryUrl(doc.fileUrl) }))),
    };
  }

  /**
   * 7. HR: Verify Candidate Profile and Documents
   */
  async hrVerifyCandidate(organizationId, candidateId, hrUserId, verificationData) {
    const candidate = await prisma.onboardingCandidate.findFirst({
      where: { id: candidateId, organizationId },
      include: { documents: true },
    });

    if (!candidate) {
      const error = new Error("Candidate record not found");
      error.statusCode = 404;
      throw error;
    }

    if (candidate.status === "ACTIVATED") {
      const error = new Error("Candidate has already been activated");
      error.statusCode = 400;
      throw error;
    }

    const { hrNotes, documentVerifications = [], action = "APPROVE" } = verificationData;

    // Update individual document statuses if supplied
    for (const docReview of documentVerifications) {
      const { documentId, status, rejectionReason } = docReview;
      if (documentId && ["VERIFIED", "REJECTED"].includes(status)) {
        await prisma.onboardingDocument.updateMany({
          where: { id: documentId, candidateId: candidate.id },
          data: {
            status,
            rejectionReason: status === "REJECTED" ? rejectionReason || "Document rejected by HR" : null,
            verifiedBy: hrUserId,
            verifiedAt: new Date(),
          },
        });
      }
    }

    // Refresh document records to check verification completion
    const updatedDocs = await prisma.onboardingDocument.findMany({
      where: { candidateId: candidate.id },
    });

    let newStatus = candidate.status;
    if (action === "REJECT") {
      newStatus = "REJECTED";
    } else {
      // If HR explicitly verifies candidate, transition to HR_VERIFIED
      newStatus = "HR_VERIFIED";
    }

    return await prisma.onboardingCandidate.update({
      where: { id: candidate.id },
      data: {
        status: newStatus,
        hrReviewerId: hrUserId,
        hrNotes: keepRehireMarker(candidate.hrNotes, hrNotes),
        hrVerifiedAt: new Date(),
      },
      include: {
        documents: true,
        branch: { select: { id: true, name: true } },
        department: { select: { id: true, name: true } },
      },
    });
  }

  /**
   * 8. Admin: Final Approval and Automatic Account Activation
   */
  async adminApproveAndActivate(organizationId, candidateId, adminUserId, approvalData = {}) {
    const candidate = await prisma.onboardingCandidate.findFirst({
      where: { id: candidateId, organizationId },
      include: {
        organization: true,
        branch: true,
        department: true,
        documents: true,
      },
    });

    if (!candidate) {
      const error = new Error("Candidate record not found");
      error.statusCode = 404;
      throw error;
    }

    if (candidate.status === "ACTIVATED") {
      const error = new Error("This candidate profile has already been activated");
      error.statusCode = 400;
      throw error;
    }

    const existingUser = await prisma.user.findUnique({
      where: {
        organizationId_email: {
          organizationId,
          email: candidate.email,
        },
      },
      include: { employee: { include: { salaryStructure: true } } },
    });

    const {
      adminNotes,
      initialPassword,
      employeeCode,
      role = "EMPLOYEE",
      actorRole = "COMPANY_ADMIN",
    } = approvalData;
    const actualJoiningDate = approvalData.actualJoiningDate
      ? parseJoiningDate(approvalData.actualJoiningDate)
      : new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()));
    if (!actualJoiningDate) throw joiningDateError();

    const tempPassword = initialPassword && String(initialPassword).trim()
      ? String(initialPassword).trim()
      : generateTempPassword();
    const passwordHash = await bcrypt.hash(tempPassword, 10);
    const assignedRole = resolveAssignableRole(role, actorRole);
    // The new code continues this company's own sequence (its prefix and last number), after its joining date.
    const finalEmployeeCode =
      employeeCode?.trim() || await getNextEmployeeCode(organizationId, prisma, "EMPLOYEE", candidate.organization?.name, actualJoiningDate);

    // Prepare Offer Letter data compilation
    const offerLetterRef = `WP-OFF-${new Date().getFullYear()}-${Math.floor(1000 + Math.random() * 9000)}`;
    // Salary input is gross monthly. Legacy candidates are converted from annual CTC.
    const salaryVal = requireCandidateGrossMonthly(candidate);
    const basic = Math.round(salaryVal * 0.5);
    const hra = Math.round(salaryVal * 0.3);
    const specialAllowance = Math.round(salaryVal * 0.2);
    const chosenOfferTemplate = resolveOfferTemplate(candidate.organization, approvalData.templateId);
    const offerTemplate = chosenOfferTemplate.template;
    const attendancePolicy = await prisma.attendancePolicy.findUnique({ where: { organizationId }, select: { probationMonths: true, weeklyOffDays: true } });

    const offerLetterData = {
      organizationId,
      referenceNo: offerLetterRef,
      issuedDate: new Date().toISOString().split("T")[0],
      candidateName: `${candidate.firstName} ${candidate.lastName || ""}`.trim(),
      employeeCode: finalEmployeeCode,
      email: candidate.email,
      phone: candidate.phone,
      currentAddress: candidate.currentAddress || "Not specified",
      designation: candidate.designation,
      department: candidate.department?.name || "General",
      branch: candidate.branch?.name || "Corporate Headquarters",
      expectedJoinDate: candidate.expectedJoinDate.toISOString().split("T")[0],
      organizationName: candidate.organization.name,
      companyAddress: candidate.organization.address || "Company address not configured",
      companyLogoUrl: emailLogoUrl(candidate.organization),
      compensation: {
        ctcAnnual: salaryVal * 12,
        grossMonthly: salaryVal,
        basicMonthly: basic,
        hraMonthly: hra,
        specialAllowanceMonthly: specialAllowance,
      },
      terms: {
        probationMonths: attendancePolicy?.probationMonths ?? 3,
        noticePeriodDays: 30,
        workingHours: await offerWorkingHours(organizationId, candidate, attendancePolicy),
      },
      template: offerTemplate,
      templateId: chosenOfferTemplate.id,
      templateName: chosenOfferTemplate.name,
      templateVersion: offerTemplate.version,
    };

    // Execute atomic transaction for user, employee, candidate activation, and offer letter
    const result = await prisma.$transaction(async (tx) => {
      const needsEmployee = !existingUser?.employee;
      if (needsEmployee) await assertSeatAvailable(organizationId, tx);

      // Reuse an account created earlier by offer acceptance. This makes the
      // admin approval endpoint safe to retry after a partially completed flow.
      const newUser = existingUser || await tx.user.create({
        data: {
          organizationId,
          email: candidate.email,
          passwordHash,
          role: assignedRole,
          mustChangePassword: true,
          isActive: true,
          // Converted from a vetted onboarding candidate, not self-registered.
          emailVerifiedAt: new Date(),
          avatarUrl: candidate.avatarUrl,
          avatarStorageKey: candidate.avatarStorageKey,
        },
      });

      if (existingUser && (candidate.avatarUrl || candidate.avatarStorageKey)) {
        await tx.user.update({
          where: { id: existingUser.id },
          data: {
            avatarUrl: candidate.avatarUrl,
            avatarStorageKey: candidate.avatarStorageKey,
          },
        });
      }

      const candidateAvatar = resolveAvatarUrl({
        firstName: candidate.firstName,
        lastName: candidate.lastName,
        employeeCode: finalEmployeeCode,
      });

      // 2. Create Employee, unless the offer acceptance already created it.
      const newEmployee = existingUser?.employee
        ? await tx.employee.update({
          where: { id: existingUser.employee.id },
          data: { status: "PROBATION", dateOfJoining: actualJoiningDate },
        })
        : await tx.employee.create({
          data: {
            organizationId,
            userId: newUser.id,
            employeeCode: finalEmployeeCode,
            firstName: candidate.firstName,
            lastName: candidate.lastName,
            phone: candidate.phone,
            avatarUrl: candidate.avatarUrl || candidateAvatar,
            avatarStorageKey: candidate.avatarStorageKey || null,
            status: "PROBATION",
            branchId: candidate.branchId,
            departmentId: candidate.departmentId,
            shiftId: candidate.shiftId,
            // Promote the fields the candidate already provided so they are not
            // silently dropped after conversion.
            designation: candidate.designation || null,
            dateOfJoining: actualJoiningDate,
            dateOfBirth: candidate.dateOfBirth || null,
            gender: ["MALE", "FEMALE"].includes(String(candidate.gender || "").trim().toUpperCase())
              ? String(candidate.gender).trim().toUpperCase()
              : null,
            workEmail: candidate.email || null,
            panNumber: candidate.panNumber || null,
            uanNumber: candidate.uanNumber || null,
            bankName: candidate.bankName || null,
            bankAccountNumber: candidate.accountNumber || candidate.bankAccountNumber || null,
            bankIfsc: candidate.ifscCode || candidate.bankIfsc || null,
            emergencyContactName: candidate.emergencyContactName || null,
            emergencyContactPhone: candidate.emergencyContactPhone || null,
            address: candidate.currentAddress || candidate.permanentAddress || candidate.address || null,
          },
        });

      if (existingUser?.employee && (candidate.avatarUrl || candidate.avatarStorageKey)) {
        await tx.employee.update({
          where: { id: existingUser.employee.id },
          data: {
            avatarUrl: candidate.avatarUrl,
            avatarStorageKey: candidate.avatarStorageKey,
          },
        });
      }

      // 3. Create initial Salary Structure
      if (!existingUser?.employee?.salaryStructure) {
        await tx.salaryStructure.create({
          data: {
            organizationId,
            employeeId: newEmployee.id,
            annualCtc: salaryVal * 12,
            monthlyCtc: salaryVal,
            baseSalary: basic,
            hra: hra,
            special: specialAllowance,
          },
        });
      }

      // 4. Direct activation is the explicit no-offer route. Do not create a
      // misleading offer snapshot or dispatch an offer after activation.
      const activatedCandidate = await tx.onboardingCandidate.update({
        where: { id: candidate.id },
        data: {
          status: "ACTIVATED",
          actualJoiningDate,
          joiningConfirmedAt: new Date(),
          joiningConfirmedBy: adminUserId,
          adminApproverId: adminUserId,
          adminNotes: adminNotes ? String(adminNotes).trim() : null,
          adminApprovedAt: new Date(),
          employeeId: newEmployee.id,
        },
        include: {
          branch: { select: { id: true, name: true } },
          department: { select: { id: true, name: true } },
          documents: true,
        },
      });

      return {
        user: newUser,
        employee: newEmployee,
        candidate: activatedCandidate,
        offerLetter: null,
        temporaryPassword: existingUser ? null : tempPassword,
      };
    });

    // A rehire takes back the company chart seats of the earlier record, once. Never blocks joining.
    try {
      await require("./org-chart-lifecycle.service").onRehire({ organizationId, newEmployeeId: result.employee.id, hrNotes: result.candidate?.hrNotes || candidate.hrNotes, performedById: adminUserId });
    } catch (error) {
      console.warn("[OnboardingActivate] Org chart rehire sync failed:", error.message);
    }

    await require("./org-chart-department.service").placeSafely(organizationId, [result.employee.id], adminUserId);

    await announcementService.createNewJoiner(
      organizationId,
      result.employee,
      adminUserId,
    );

    if (candidate.offerLetterData && result.employee?.id) {
      await this.storeOfferLetterOnEmployee(organizationId, result.employee.id, candidate.offerLetterData, candidate.organization)
        .catch((error) => console.warn("[OnboardingActivate] Offer letter profile storage failed:", error.message));
    }

    // Send only the account welcome message for the direct activation path.
    const candEmail = candidate.email;
    const candName = `${candidate.firstName} ${candidate.lastName || ""}`.trim();

    if (candEmail && result.temporaryPassword) {
      emailService
        .sendEmployeeWelcomeEmail(candEmail, candName, {
          organizationName: candidate.organization?.name || "Clocked",
          companyLogoUrl: emailLogoUrl(candidate.organization),
          tempPassword: result.temporaryPassword,
          loginUrl: `${process.env.FRONTEND_URL || "http://localhost:3000"}/login`,
          role: "EMPLOYEE",
        })
        .catch((e) => console.warn("[OnboardingActivate] Welcome email failed:", e.message));
    }

    return {
      ...result,
      user: (() => {
        const safeUser = { ...result.user };
        delete safeUser.avatarStorageKey;
        return {
          ...safeUser,
          avatarUrl: result.employee?.avatarStorageKey
            ? `/api/employees/${encodeURIComponent(String(result.employee.id))}/avatar-file`
            : result.user.avatarUrl,
        };
      })(),
      employee: presentEmployeeImage(result.employee),
      candidate: withoutCandidateAvatarKey(result.candidate),
    };
  }

  async rescheduleJoining(organizationId, candidateId, actorId, joiningData = {}) {
    const candidate = await prisma.onboardingCandidate.findFirst({
      where: { id: candidateId, organizationId },
      include: { organization: { select: { name: true, logoUrl: true, logoStorageKey: true } } },
    });
    if (!candidate) throw Object.assign(new Error("Candidate record not found"), { statusCode: 404 });
    if (!["OFFER_ACCEPTED", "PRE_JOINING", "JOINING_RESCHEDULED"].includes(candidate.status)) {
      throw Object.assign(new Error("Only an accepted offer can be rescheduled"), { statusCode: 400 });
    }
    const newDate = parseJoiningDate(joiningData.joiningDate || joiningData.expectedJoinDate);
    if (!newDate) throw joiningDateError();
    const todayUtc = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()));
    if (newDate < todayUtc) {
      throw Object.assign(new Error("The new joining date cannot be in the past"), { statusCode: 400 });
    }
    if (!String(joiningData.reason || "").trim()) {
      throw Object.assign(new Error("A reason is required when rescheduling the joining date"), { statusCode: 400 });
    }
    const offerLetterData = candidate.offerLetterData && typeof candidate.offerLetterData === "object"
      ? { ...candidate.offerLetterData, expectedJoinDate: newDate.toISOString().split("T")[0] }
      : candidate.offerLetterData;
    const updated = await prisma.onboardingCandidate.update({
      where: { id: candidate.id },
      data: {
        status: "JOINING_RESCHEDULED",
        expectedJoinDate: newDate,
        joiningRescheduledFrom: candidate.expectedJoinDate,
        joiningRescheduleReason: String(joiningData.reason).trim(),
        offerLetterData,
        reminder7SentAt: null,
        reminder2SentAt: null,
        joiningDayReminderAt: null,
        adminNotes: actorId ? `${candidate.adminNotes || ""}${candidate.adminNotes ? "\n" : ""}Joining date rescheduled by ${actorId}` : candidate.adminNotes,
      },
      include: { branch: { select: { id: true, name: true } }, department: { select: { id: true, name: true } } },
    });

    // Tell the candidate about the new date. Delivery is best-effort: a mail outage must not undo the change.
    if (candidate.email) {
      Promise.resolve(emailService.sendJoiningRescheduledEmail(
        candidate.email,
        `${candidate.firstName} ${candidate.lastName || ""}`.trim(),
        {
          designation: candidate.designation,
          newDate,
          previousDate: candidate.expectedJoinDate,
          onboardingUrl: candidate.token ? `${process.env.FRONTEND_URL || "http://localhost:3000"}/onboarding/portal/${candidate.token}` : undefined,
          companyName: candidate.organization?.name,
          companyLogoUrl: emailLogoUrl(candidate.organization),
        },
      )).catch((error) => console.warn("[OnboardingReschedule] Email failed:", error?.message));
    }
    return updated;
  }

  async markNoShow(organizationId, candidateId, actorId, noShowData = {}) {
    const candidate = await prisma.onboardingCandidate.findFirst({ where: { id: candidateId, organizationId } });
    if (!candidate) throw Object.assign(new Error("Candidate record not found"), { statusCode: 404 });
    if (!["OFFER_ACCEPTED", "PRE_JOINING", "JOINING_RESCHEDULED"].includes(candidate.status)) {
      throw Object.assign(new Error("Only an accepted pre-joining candidate can be marked as no-show"), { statusCode: 400 });
    }
    return prisma.onboardingCandidate.update({
      where: { id: candidate.id },
      data: {
        status: "NO_SHOW",
        noShowAt: new Date(),
        noShowReason: String(noShowData.reason || "Candidate did not join on the confirmed date").trim(),
        revokedAt: new Date(),
        adminNotes: actorId ? `${candidate.adminNotes || ""}${candidate.adminNotes ? "\n" : ""}Marked no-show by ${actorId}` : candidate.adminNotes,
      },
      include: { branch: { select: { id: true, name: true } }, department: { select: { id: true, name: true } } },
    });
  }

  /**
   * 9. Generate or Retrieve Offer Letter
   */
  async generateOfferLetter(organizationId, candidateId) {
    const candidate = await prisma.onboardingCandidate.findFirst({
      where: { id: candidateId, organizationId },
      include: {
        organization: true,
        branch: true,
        department: true,
      },
    });

    if (!candidate) {
      const error = new Error("Candidate record not found");
      error.statusCode = 404;
      throw error;
    }

    if (candidate.offerLetterData) {
      // Offers already sent keep their issued terms as a snapshot. Unsent
      // generated offers can safely be refreshed from the current company/shift policy.
      let offerLetter = candidate.offerLetterData;
      if (!["OFFER_SENT", "OFFER_ACCEPTED", "PRE_JOINING", "JOINING_RESCHEDULED", "ACTIVATED"].includes(candidate.status)) {
        const workingHours = await offerWorkingHours(organizationId, candidate);
        if (offerLetter?.terms?.workingHours !== workingHours) {
          offerLetter = { ...offerLetter, terms: { ...(offerLetter.terms || {}), workingHours } };
          await prisma.onboardingCandidate.update({ where: { id: candidate.id }, data: { offerLetterData: offerLetter } });
        }
      }
      return {
        offerLetter,
        referenceNo: candidate.offerLetterRef,
        generatedAt: candidate.offerLetterGeneratedAt,
      };
    }

    // Generate on demand if not yet cached
    const offerLetterRef =
      candidate.offerLetterRef ||
      `WP-OFF-${new Date().getFullYear()}-${Math.floor(1000 + Math.random() * 9000)}`;
    const salaryVal = requireCandidateGrossMonthly(candidate);
    const basic = Math.round(salaryVal * 0.5);
    const hra = Math.round(salaryVal * 0.3);
    const specialAllowance = Math.round(salaryVal * 0.2);
    const chosenOfferTemplate = resolveOfferTemplate(candidate.organization);
    const offerTemplate = chosenOfferTemplate.template;

    const offerLetterData = {
      organizationId,
      referenceNo: offerLetterRef,
      issuedDate: new Date().toISOString().split("T")[0],
      candidateName: `${candidate.firstName} ${candidate.lastName || ""}`.trim(),
      employeeCode: candidate.employeeCode || candidate.employee?.employeeCode || "",
      email: candidate.email,
      phone: candidate.phone,
      currentAddress: candidate.currentAddress || "Not specified",
      designation: candidate.designation,
      department: candidate.department?.name || "General",
      branch: candidate.branch?.name || "Corporate Headquarters",
      expectedJoinDate: candidate.expectedJoinDate.toISOString().split("T")[0],
      organizationName: candidate.organization.name,
      companyAddress: candidate.organization.address || "Company address not configured",
      companyLogoUrl: emailLogoUrl(candidate.organization),
      compensation: {
        ctcAnnual: salaryVal * 12,
        grossMonthly: salaryVal,
        basicMonthly: basic,
        hraMonthly: hra,
        specialAllowanceMonthly: specialAllowance,
      },
      terms: {
        probationMonths: (await prisma.attendancePolicy.findUnique({ where: { organizationId }, select: { probationMonths: true } }))?.probationMonths ?? 3,
        noticePeriodDays: 30,
        workingHours: await offerWorkingHours(organizationId, candidate),
      },
      template: offerTemplate,
      templateId: chosenOfferTemplate.id,
      templateName: chosenOfferTemplate.name,
      templateVersion: offerTemplate.version,
    };

    await prisma.onboardingCandidate.update({
      where: { id: candidate.id },
      data: {
        offerLetterRef,
        offerLetterData,
        offerLetterGeneratedAt: new Date(),
      },
    });

    return {
      offerLetter: offerLetterData,
      referenceNo: offerLetterRef,
      generatedAt: new Date(),
    };
  }

  /**
   * 10. Admin Approval -> Generate Offer Letter
   */
  async adminApproveAndGenerateOffer(organizationId, candidateId, adminUserId, approvalData = {}) {
    const candidate = await prisma.onboardingCandidate.findFirst({
      where: { id: candidateId, organizationId },
      include: { organization: true, branch: true, department: true },
    });

    if (!candidate) {
      const error = new Error("Candidate record not found");
      error.statusCode = 404;
      throw error;
    }

    if (!["HR_VERIFIED", "ADMIN_APPROVED", "OFFER_GENERATED"].includes(candidate.status)) {
      const error = new Error("Candidate must be HR verified before an offer can be generated");
      error.statusCode = 400;
      throw error;
    }

    const { adminNotes } = approvalData;
    const requestedJoiningDate = approvalData.confirmedJoiningDate || approvalData.expectedJoinDate || approvalData.joiningDate;
    const approvedJoiningDate = requestedJoiningDate ? parseJoiningDate(requestedJoiningDate) : candidate.expectedJoinDate;
    if (!approvedJoiningDate) throw joiningDateError();

    // Once an offer is sent, changing the joining date must happen through a
    // new approval cycle. Never silently mutate the accepted offer snapshot.
    if (candidate.status === "OFFER_SENT") {
      const error = new Error("This offer has already been sent. Withdraw it before generating a new version.");
      error.statusCode = 409;
      throw error;
    }

    // Generate Offer Letter
    const offerLetterRef = `WP-OFF-${new Date().getFullYear()}-${Math.floor(1000 + Math.random() * 9000)}`;
    const salaryVal = requireCandidateGrossMonthly(candidate);
    const basic = Math.round(salaryVal * 0.5);
    const hra = Math.round(salaryVal * 0.3);
    const specialAllowance = Math.round(salaryVal * 0.2);
    const chosenOfferTemplate = resolveOfferTemplate(candidate.organization, approvalData.templateId);
    const offerTemplate = chosenOfferTemplate.template;

    const offerLetterData = {
      organizationId,
      referenceNo: offerLetterRef,
      issuedDate: new Date().toISOString().split("T")[0],
      candidateName: `${candidate.firstName} ${candidate.lastName || ""}`.trim(),
      employeeCode: candidate.employeeCode || candidate.employee?.employeeCode || "",
      email: candidate.email,
      phone: candidate.phone,
      currentAddress: candidate.currentAddress || "Not specified",
      designation: candidate.designation,
      department: candidate.department?.name || "General",
      branch: candidate.branch?.name || "Corporate Headquarters",
      expectedJoinDate: approvedJoiningDate.toISOString().split("T")[0],
      organizationName: candidate.organization.name,
      companyAddress: candidate.organization.address || "Company address not configured",
      companyLogoUrl: emailLogoUrl(candidate.organization),
      compensation: {
        ctcAnnual: salaryVal * 12,
        grossMonthly: salaryVal,
        basicMonthly: basic,
        hraMonthly: hra,
        specialAllowanceMonthly: specialAllowance,
      },
      terms: {
        probationMonths: (await prisma.attendancePolicy.findUnique({ where: { organizationId }, select: { probationMonths: true } }))?.probationMonths ?? 3,
        noticePeriodDays: 30,
        workingHours: await offerWorkingHours(organizationId, candidate),
      },
      template: offerTemplate,
      templateId: chosenOfferTemplate.id,
      templateName: chosenOfferTemplate.name,
      templateVersion: offerTemplate.version,
    };

    return await prisma.onboardingCandidate.update({
      where: { id: candidate.id },
      data: {
        status: "OFFER_GENERATED",
        expectedJoinDate: approvedJoiningDate,
        adminApproverId: adminUserId,
        adminNotes: adminNotes ? String(adminNotes).trim() : null,
        adminApprovedAt: new Date(),
        offerLetterRef,
        offerLetterData,
        offerLetterGeneratedAt: new Date(),
      },
      include: {
        branch: { select: { id: true, name: true } },
        department: { select: { id: true, name: true } },
        documents: true,
      },
    });
  }

  /**
   * 11. HR Review -> Send to Employee
   */
  async hrReviewAndSendOffer(organizationId, candidateId, hrUserId, sendData = {}) {
    const candidate = await prisma.onboardingCandidate.findFirst({
      where: { id: candidateId, organizationId },
      include: { organization: true, branch: true, department: true },
    });

    if (!candidate) {
      const error = new Error("Candidate record not found");
      error.statusCode = 404;
      throw error;
    }

    if (!candidate.offerLetterData) {
      const error = new Error("Offer letter has not been generated yet by Admin");
      error.statusCode = 400;
      throw error;
    }

    const isResend = sendData.resend === true && candidate.status === "OFFER_SENT";
    if (!["OFFER_GENERATED", "ADMIN_APPROVED"].includes(candidate.status) && !isResend) {
      const error = new Error("Candidate is not ready for offer dispatch");
      error.statusCode = 400;
      throw error;
    }

    const { hrReviewNotes } = sendData;
    const deliveryChannel = "EMAIL";
    let offerLetterData = candidate.offerLetterData;
    if (!isResend) {
      const salaryMonthly = requireCandidateGrossMonthly(candidate);
      const chosenOfferTemplate = resolveOfferTemplate(candidate.organization, sendData.templateId, candidate.offerLetterData?.templateId);
      const offerTemplate = chosenOfferTemplate.template;
      offerLetterData = {
        ...(candidate.offerLetterData || {}),
        organizationId,
        referenceNo: candidate.offerLetterRef || candidate.offerLetterData?.referenceNo || `WP-OFF-${new Date().getFullYear()}-${Math.floor(1000 + Math.random() * 9000)}`,
        issuedDate: new Date().toISOString().split("T")[0],
        candidateName: `${candidate.firstName} ${candidate.lastName || ""}`.trim(),
        employeeCode: candidate.employeeCode || candidate.offerLetterData?.employeeCode || "",
        email: candidate.email,
        phone: candidate.phone,
        currentAddress: candidate.currentAddress || "Not specified",
        designation: candidate.designation || "To be confirmed",
        department: candidate.department?.name || "General",
        branch: candidate.branch?.name || "Corporate Headquarters",
        expectedJoinDate: candidate.expectedJoinDate?.toISOString().split("T")[0] || candidate.offerLetterData?.expectedJoinDate,
        organizationName: candidate.organization?.name,
        companyAddress: candidate.organization?.address || "Company address not configured",
        companyLogoUrl: emailLogoUrl(candidate.organization),
        salary: salaryMonthly,
        compensation: {
          ctcAnnual: salaryMonthly * 12,
          grossMonthly: salaryMonthly,
          basicMonthly: Math.round(salaryMonthly * 0.5),
          hraMonthly: Math.round(salaryMonthly * 0.3),
          specialAllowanceMonthly: Math.round(salaryMonthly * 0.2),
        },
        terms: {
          ...(candidate.offerLetterData?.terms || {
            probationMonths: (await prisma.attendancePolicy.findUnique({ where: { organizationId }, select: { probationMonths: true } }))?.probationMonths ?? 3,
            noticePeriodDays: 30,
          }),
          workingHours: await offerWorkingHours(organizationId, candidate),
        },
        template: offerTemplate,
        templateId: chosenOfferTemplate.id,
        templateName: chosenOfferTemplate.name,
        templateVersion: offerTemplate.version,
      };
    }

    const offerUrl = `${process.env.FRONTEND_URL || "http://localhost:3000"}/onboarding/portal/${candidate.token}`;
    const candidateName = `${candidate.firstName} ${candidate.lastName || ""}`.trim();
    // Always use the candidate record as the source of truth, including when
    // an older offer snapshot is resent.
    offerLetterData = {
      ...offerLetterData,
      candidateName,
      email: candidate.email,
    };
      const offerMessage = {
      designation: offerLetterData.designation,
      department: offerLetterData.department,
      expectedJoinDate: offerLetterData.expectedJoinDate,
      salary: offerLetterData.compensation?.grossMonthly || offerLetterData.salary,
      offerUrl,
      offerLetterData,
      companyName: candidate.organization?.name,
      companyLogoUrl: emailLogoUrl(candidate.organization),
      // Keep retries for the same offer version from dispatching duplicate mail
      // when the provider accepted it but the API response was lost upstream.
      idempotencyKey: isResend
        ? (sendData.idempotencyKey || crypto.randomUUID())
        : `onboarding-offer/${candidate.id}/${offerLetterData.referenceNo}`,
    };
    const emailDelivery = await emailService.sendOfferLetterEmail(candidate.email, candidateName, offerMessage)
      .catch((error) => ({ success: false, error: error.message || String(error) }));
    if (!emailDelivery?.success) {
      throw emailDeliveryError(emailDelivery, "Offer email could not be delivered. Check email configuration and try again.");
    }

    const updated = await prisma.onboardingCandidate.update({
      where: { id: candidate.id },
      data: {
        status: "OFFER_SENT",
        offerSentAt: new Date(),
        offerLetterRef: offerLetterData.referenceNo,
        offerLetterData,
        offerLetterGeneratedAt: candidate.offerLetterGeneratedAt || new Date(),
        hrNotes: keepRehireMarker(candidate.hrNotes, hrReviewNotes),
      },
      include: {
        branch: { select: { id: true, name: true } },
        department: { select: { id: true, name: true } },
        documents: true,
      },
    });
    return { ...updated, deliveryChannel, emailDelivery, resent: isResend };
  }

  /**
   * 12. Employee Accept / Reject Offer
   */
  async respondToOffer(token, responseData) {
    const candidate = await prisma.onboardingCandidate.findUnique({
      where: { token },
      include: { organization: true, branch: true, department: true },
    });

    if (!candidate) {
      const error = new Error("Invalid or expired onboarding token");
      error.statusCode = 404;
      throw error;
    }
    assertPortalCandidate(candidate);

    // Accept the documented contract and the older frontend contract so a
    // stale portal build cannot fail with a misleading "Invalid action" error.
    const rawAction = responseData?.action ?? responseData?.response;
    const actionAliases = { ACCEPTED: "ACCEPT", REJECTED: "REJECT" };
    const action = actionAliases[String(rawAction || "").trim().toUpperCase()] || String(rawAction || "").trim().toUpperCase();
    const signature = responseData?.signature;
    const reason = responseData?.reason ?? responseData?.note;

    if (!["ACCEPT", "REJECT"].includes(action)) {
      const error = new Error("Invalid action. Must be 'ACCEPT' or 'REJECT'");
      error.statusCode = 400;
      throw error;
    }

    if (action === "REJECT") {
      const rejected = await prisma.onboardingCandidate.update({
        where: { id: candidate.id },
        data: {
          status: "OFFER_REJECTED",
          offerRejectReason: reason ? String(reason).trim() : "Candidate declined offer terms",
          offerRespondedAt: new Date(),
        },
      });
      return {
        status: "OFFER_REJECTED",
        message: "Offer declined successfully",
        candidate: rejected,
      };
    }

    // action === "ACCEPT"
    if (!signature || !signature.trim()) {
      const error = new Error("Digital signature is required to accept the offer letter");
      error.statusCode = 400;
      throw error;
    }

    // Acceptance is not joining. Keep the candidate in the pre-joining
    // pipeline until HR confirms the person actually joined.
    const accepted = await prisma.onboardingCandidate.update({
      where: { id: candidate.id },
      data: {
        status: "PRE_JOINING",
        candidateSignature: signature.trim(),
        offerRespondedAt: new Date(),
      },
      include: {
        branch: { select: { id: true, name: true } },
        department: { select: { id: true, name: true } },
      },
    });

    return {
      status: "PRE_JOINING",
      message: "Offer accepted. Your employee account will be activated after HR confirms your joining.",
      candidate: accepted,
      employee: null,
    };

  }
}

module.exports = new OnboardingService();
