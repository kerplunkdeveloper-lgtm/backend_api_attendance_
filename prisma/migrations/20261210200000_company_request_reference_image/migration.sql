ALTER TABLE "CompanyRequest"
  ADD COLUMN IF NOT EXISTS "referenceImageProvider" TEXT,
  ADD COLUMN IF NOT EXISTS "referenceImageKey" TEXT,
  ADD COLUMN IF NOT EXISTS "referenceImageUrl" TEXT;
