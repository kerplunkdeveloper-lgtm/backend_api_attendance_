ALTER TABLE "ChatMember"
ADD COLUMN "clearedAt" TIMESTAMP(3);

ALTER TABLE "ChatMessage"
ADD COLUMN "deletedAt" TIMESTAMP(3),
ADD COLUMN "deletedByUserId" TEXT;

CREATE INDEX "ChatMessage_deletedAt_idx"
ON "ChatMessage"("deletedAt");
