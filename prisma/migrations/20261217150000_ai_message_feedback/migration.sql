-- AI Assistant: keep result cards with each answer and collect thumbs up/down feedback.
ALTER TABLE "AIMessage"
  ADD COLUMN "metadata" JSONB,
  ADD COLUMN "feedback" TEXT,
  ADD COLUMN "feedbackNote" TEXT,
  ADD COLUMN "feedbackAt" TIMESTAMP(3);

CREATE INDEX "AIMessage_organizationId_feedback_feedbackAt_idx"
  ON "AIMessage"("organizationId", "feedback", "feedbackAt");
