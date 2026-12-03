ALTER TABLE "EmployeeDocument"
ADD COLUMN "customDocumentType" TEXT;

CREATE INDEX "EmployeeDocument_customDocumentType_idx"
ON "EmployeeDocument"("customDocumentType");
