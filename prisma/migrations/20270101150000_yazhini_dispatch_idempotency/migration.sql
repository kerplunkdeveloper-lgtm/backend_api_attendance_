ALTER TABLE "YazhiniCall"
  ADD COLUMN "dispatchRequestId" TEXT;

CREATE UNIQUE INDEX "YazhiniCall_dispatchRequestId_key"
  ON "YazhiniCall"("dispatchRequestId");
