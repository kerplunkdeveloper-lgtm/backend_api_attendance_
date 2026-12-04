ALTER TYPE "SupportTicketCategory" ADD VALUE IF NOT EXISTS 'IT_SUPPORT';

ALTER TABLE "SupportTicket"
  ADD COLUMN "supportTeam" TEXT DEFAULT 'IT_SUPPORT',
  ADD COLUMN "requestType" TEXT,
  ADD COLUMN "assetType" TEXT,
  ADD COLUMN "expectedDeliveryDate" TIMESTAMP(3);

CREATE INDEX "SupportTicket_organizationId_supportTeam_status_idx"
  ON "SupportTicket"("organizationId", "supportTeam", "status");
