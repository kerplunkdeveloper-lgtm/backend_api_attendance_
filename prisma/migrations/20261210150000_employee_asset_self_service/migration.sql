ALTER TABLE "Asset" ALTER COLUMN "category" DROP DEFAULT;
ALTER TABLE "Asset" ALTER COLUMN "category" TYPE TEXT USING "category"::text;
ALTER TABLE "Asset" ALTER COLUMN "category" SET DEFAULT 'LAPTOP';
DROP TYPE "AssetCategory";

ALTER TABLE "Asset"
  ADD COLUMN "ownershipType" TEXT NOT NULL DEFAULT 'COMPANY_OWNED',
  ADD COLUMN "approvalStatus" TEXT NOT NULL DEFAULT 'APPROVED',
  ADD COLUMN "usagePurpose" TEXT,
  ADD COLUMN "assetIdentificationNumber" TEXT,
  ADD COLUMN "quantity" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "subcategory" TEXT,
  ADD COLUMN "submittedById" TEXT,
  ADD COLUMN "departmentId" TEXT,
  ADD COLUMN "branchId" TEXT,
  ADD COLUMN "approvedAt" TIMESTAMP(3),
  ADD COLUMN "rejectedReason" TEXT;

CREATE INDEX "Asset_organizationId_approvalStatus_idx" ON "Asset"("organizationId", "approvalStatus");
CREATE INDEX "Asset_submittedById_idx" ON "Asset"("submittedById");
ALTER TABLE "Asset" ADD CONSTRAINT "Asset_submittedById_fkey" FOREIGN KEY ("submittedById") REFERENCES "Employee"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "AssetCategory" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "parentId" TEXT,
  "fields" JSONB,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "approvalStatus" TEXT NOT NULL DEFAULT 'APPROVED',
  "requestedById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "AssetCategory_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AssetCategory_organizationId_name_parentId_key" ON "AssetCategory"("organizationId", "name", "parentId");
CREATE INDEX "AssetCategory_organizationId_active_idx" ON "AssetCategory"("organizationId", "active");
CREATE INDEX "AssetCategory_organizationId_approvalStatus_idx" ON "AssetCategory"("organizationId", "approvalStatus");
ALTER TABLE "AssetCategory" ADD CONSTRAINT "AssetCategory_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AssetCategory" ADD CONSTRAINT "AssetCategory_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "AssetCategory"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "AssetApproval" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "assetId" TEXT NOT NULL,
  "approverId" TEXT,
  "stage" TEXT NOT NULL,
  "decision" TEXT NOT NULL DEFAULT 'PENDING',
  "comment" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "decidedAt" TIMESTAMP(3),
  CONSTRAINT "AssetApproval_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "AssetApproval_organizationId_decision_stage_idx" ON "AssetApproval"("organizationId", "decision", "stage");
CREATE INDEX "AssetApproval_assetId_createdAt_idx" ON "AssetApproval"("assetId", "createdAt");
ALTER TABLE "AssetApproval" ADD CONSTRAINT "AssetApproval_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AssetApproval" ADD CONSTRAINT "AssetApproval_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "Asset"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AssetApproval" ADD CONSTRAINT "AssetApproval_approverId_fkey" FOREIGN KEY ("approverId") REFERENCES "Employee"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "AssetSettings" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "config" JSONB NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "AssetSettings_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AssetSettings_organizationId_key" ON "AssetSettings"("organizationId");
ALTER TABLE "AssetSettings" ADD CONSTRAINT "AssetSettings_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
