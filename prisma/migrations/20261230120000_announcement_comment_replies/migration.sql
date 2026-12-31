ALTER TABLE "AnnouncementComment" ADD COLUMN "parentId" TEXT;

CREATE TABLE "AnnouncementCommentReaction" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "commentId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AnnouncementCommentReaction_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "AnnouncementComment_parentId_idx" ON "AnnouncementComment"("parentId");
CREATE UNIQUE INDEX "AnnouncementCommentReaction_commentId_userId_key" ON "AnnouncementCommentReaction"("commentId", "userId");
CREATE INDEX "AnnouncementCommentReaction_organizationId_commentId_idx" ON "AnnouncementCommentReaction"("organizationId", "commentId");

ALTER TABLE "AnnouncementComment" ADD CONSTRAINT "AnnouncementComment_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "AnnouncementComment"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AnnouncementCommentReaction" ADD CONSTRAINT "AnnouncementCommentReaction_commentId_fkey" FOREIGN KEY ("commentId") REFERENCES "AnnouncementComment"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AnnouncementCommentReaction" ADD CONSTRAINT "AnnouncementCommentReaction_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
