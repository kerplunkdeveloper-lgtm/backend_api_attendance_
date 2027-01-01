/** Likes and comments on notice board posts. Anyone who can see a post can react to it. */
const prisma = require("../config/database");
const notifications = require("./notification-delivery.service");
const { DISMISSED_AUTHOR, BIRTHDAY_PREFIX, ANNIVERSARY_PREFIX } = require("../utils/celebrationPosts");
const { WORKING_STATUSES } = require("../utils/employeeStatus");

const MANAGE_ROLES = ["SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"];
const ADMIN_ROLES = ["SUPER_ADMIN", "COMPANY_ADMIN"];
const MAX_COMMENT = 500;

const PERSON = {
  id: true,
  role: true,
  avatarUrl: true,
  employee: { select: { id: true, firstName: true, lastName: true, avatarUrl: true, avatarStorageKey: true } },
};

const fail = (message, statusCode = 400) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  throw error;
};

/** Name and photo only: email, role details and storage keys stay on the server. */
function toPerson(user) {
  const employee = user?.employee;
  const name = `${employee?.firstName || ""} ${employee?.lastName || ""}`.trim();
  const photoUrl = employee?.avatarStorageKey
    ? `/api/employees/${encodeURIComponent(employee.id)}/avatar-file`
    : employee?.avatarUrl || user?.avatarUrl || null;
  return {
    userId: user?.id || null,
    name: name || (ADMIN_ROLES.includes(user?.role) ? "Admin" : "Team member"),
    photoUrl,
  };
}

async function peopleById(organizationId, userIds) {
  const ids = [...new Set(userIds)];
  if (!ids.length) return new Map();
  const users = await prisma.user.findMany({ where: { organizationId, id: { in: ids } }, select: PERSON });
  return new Map(users.map((user) => [user.id, toPerson(user)]));
}

/** The post, only if this user is allowed to see it. */
async function visiblePost(organizationId, user, id) {
  const post = await prisma.announcement.findFirst({ where: { id, organizationId } });
  const expired = post?.expiresAt && new Date(post.expiresAt) <= new Date();
  if (!post || post.createdByUserId === DISMISSED_AUTHOR || (expired && !MANAGE_ROLES.includes(user.role))) {
    fail("Announcement not found.", 404);
  }
  return post;
}

/** Who a system post (birthday, anniversary, welcome) is about. It only stores names, so match on those. */
function celebrantsOf(post) {
  if (post.createdByUserId) return null;
  const title = String(post.title || "");
  if (title.startsWith(BIRTHDAY_PREFIX)) return { field: "dateOfBirth", occasion: "birthday", names: [title.slice(BIRTHDAY_PREFIX.length).trim()] };
  if (title.startsWith(ANNIVERSARY_PREFIX)) return { field: "dateOfJoining", occasion: "work anniversary", names: [title.slice(ANNIVERSARY_PREFIX.length).trim()] };
  const welcome = /^Welcome (.+) to the team!$/.exec(title);
  if (welcome) return { occasion: "welcome", names: [welcome[1]] };
  const bulk = /^Please welcome our new team members: (.+?)\.?$/.exec(String(post.body || ""));
  return bulk ? { occasion: "welcome", names: bulk[1].split(",").map((name) => name.trim()) } : null;
}

async function celebrantUserIds(organizationId, post, about) {
  const employees = await prisma.employee.findMany({
    where: { organizationId, deletedAt: null, status: { in: WORKING_STATUSES }, userId: { not: null } },
    select: { userId: true, firstName: true, lastName: true, dateOfBirth: true, dateOfJoining: true },
  });
  // Two people can share a name; the date tells them apart. A day either side covers time zones.
  const nearPostDate = (date) => date && [-1, 0, 1].some((shift) => {
    const day = new Date(new Date(post.createdAt).getTime() + shift * 86_400_000);
    return day.getUTCMonth() === date.getUTCMonth() && day.getUTCDate() === date.getUTCDate();
  });
  return about.names.flatMap((name) => {
    let matches = employees.filter((e) => `${e.firstName || ""} ${e.lastName || ""}`.trim() === name);
    if (matches.length > 1 && about.field) matches = matches.filter((e) => nearPostDate(e[about.field]));
    return matches.map((e) => e.userId);
  });
}

/** The person being celebrated, or whoever wrote the announcement, hears about new comments. */
async function notifyComment(organizationId, post, author, body, skipUserId) {
  try {
    const about = celebrantsOf(post);
    const recipients = about ? await celebrantUserIds(organizationId, post, about) : [post.createdByUserId];
    const text = body.length > 120 ? `${body.slice(0, 117)}...` : body;
    const data = [...new Set(recipients)]
      .filter((userId) => userId && userId !== author.userId && userId !== skipUserId)
      .map((userId) => ({
        organizationId,
        userId,
        title: about ? `New comment on your ${about.occasion} post` : "New comment",
        message: about ? `${author.name}: ${text}` : `${author.name} commented on ${post.title ? `"${post.title}"` : "your post"}`,
        type: "ANNOUNCEMENT",
      }));
    if (data.length) await notifications.createMany({ data });
  } catch (error) {
    console.warn("[Announcement] Comment notification failed:", error.message);
  }
}

/** Adds like and comment totals to the board. A failure here must never hide the notices themselves. */
async function attach(organizationId, user, posts) {
  const ids = posts.map((post) => post.id);
  if (!ids.length) return posts;
  try {
    const where = { organizationId, announcementId: { in: ids } };
    const [reactions, commentRows] = await Promise.all([
      prisma.announcementReaction.findMany({ where, select: { announcementId: true, userId: true }, orderBy: { createdAt: "desc" } }),
      prisma.announcementComment.groupBy({ by: ["announcementId"], where, _count: { _all: true } }),
    ]);
    const byPost = new Map(ids.map((id) => [id, []]));
    for (const row of reactions) byPost.get(row.announcementId)?.push(row.userId);
    const people = await peopleById(organizationId, [...byPost.values()].flatMap((list) => list.slice(0, 3)));
    const comments = new Map(commentRows.map((row) => [row.announcementId, row._count._all]));
    return posts.map((post) => {
      const likedBy = byPost.get(post.id);
      return {
        ...post,
        likeCount: likedBy.length,
        likedByMe: likedBy.includes(user.id),
        likers: likedBy.slice(0, 3).map((id) => people.get(id)).filter(Boolean),
        commentCount: comments.get(post.id) || 0,
      };
    });
  } catch (error) {
    console.warn("[Announcement] Likes and comments unavailable:", error.message);
    return posts;
  }
}

async function likes(organizationId, user, id) {
  await visiblePost(organizationId, user, id);
  const rows = await prisma.announcementReaction.findMany({
    where: { organizationId, announcementId: id },
    select: { userId: true },
    orderBy: { createdAt: "desc" },
    take: 500,
  });
  const people = await peopleById(organizationId, rows.map((row) => row.userId));
  return rows.map((row) => people.get(row.userId)).filter(Boolean);
}

/** Sets the state rather than toggling it, so a double request cannot undo itself. */
async function setLike(organizationId, user, id, liked) {
  if (typeof liked !== "boolean") fail("liked must be true or false.");
  await visiblePost(organizationId, user, id);
  if (liked) {
    await prisma.announcementReaction.createMany({
      data: [{ organizationId, announcementId: id, userId: user.id }],
      skipDuplicates: true,
    });
  } else {
    await prisma.announcementReaction.deleteMany({ where: { organizationId, announcementId: id, userId: user.id } });
  }
  return { liked, likeCount: await prisma.announcementReaction.count({ where: { organizationId, announcementId: id } }) };
}

/** The person who was replied to hears about it. */
async function notifyReply(organizationId, target, author, body) {
  if (target.userId === author.userId) return;
  try {
    const text = body.length > 120 ? `${body.slice(0, 117)}...` : body;
    await notifications.createMany({
      data: [{ organizationId, userId: target.userId, title: "New reply to your comment", message: `${author.name}: ${text}`, type: "ANNOUNCEMENT" }],
    });
  } catch (error) {
    console.warn("[Announcement] Reply notification failed:", error.message);
  }
}

const toComment = (row, person, user, post, likedBy = []) => ({
  id: row.id,
  announcementId: row.announcementId,
  parentId: row.parentId || null,
  likeCount: likedBy.length,
  likedByMe: likedBy.includes(user.id),
  body: row.body,
  createdAt: row.createdAt,
  author: person,
  // Your own comment, any comment on your own post, or any comment if you are an admin.
  canDelete: row.userId === user.id || post.createdByUserId === user.id || ADMIN_ROLES.includes(user.role),
});

async function comments(organizationId, user, id) {
  const post = await visiblePost(organizationId, user, id);
  const rows = await prisma.announcementComment.findMany({
    where: { organizationId, announcementId: id },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  const [people, reactions] = await Promise.all([
    peopleById(organizationId, rows.map((row) => row.userId)),
    prisma.announcementCommentReaction.findMany({
      where: { organizationId, commentId: { in: rows.map((row) => row.id) } },
      select: { commentId: true, userId: true },
    }),
  ]);
  const likedBy = new Map(rows.map((row) => [row.id, []]));
  for (const reaction of reactions) likedBy.get(reaction.commentId)?.push(reaction.userId);
  return rows.reverse().map((row) => toComment(row, people.get(row.userId) || toPerson(null), user, post, likedBy.get(row.id)));
}

/** A comment on this post, in this company. */
async function findComment(organizationId, announcementId, commentId) {
  const row = typeof commentId === "string"
    ? await prisma.announcementComment.findFirst({ where: { id: commentId, announcementId, organizationId } })
    : null;
  if (!row) fail("Comment not found.", 404);
  return row;
}

async function addComment(organizationId, user, id, value, replyTo) {
  const body = String(value ?? "").trim();
  if (!body) fail("Write a comment first.");
  if (body.length > MAX_COMMENT) fail(`Comment must be ${MAX_COMMENT} characters or fewer.`);
  const post = await visiblePost(organizationId, user, id);
  const target = replyTo ? await findComment(organizationId, id, replyTo) : null;
  // One level of replies: answering a reply stays in the same thread.
  const parentId = target ? target.parentId || target.id : null;
  const row = await prisma.announcementComment.create({ data: { organizationId, announcementId: id, userId: user.id, body, parentId } });
  const me = (await peopleById(organizationId, [user.id])).get(user.id) || toPerson(null);

  if (target) await notifyReply(organizationId, target, me, body);
  // Whoever just heard about the reply is not told a second time.
  await notifyComment(organizationId, post, me, body, target?.userId);
  return toComment(row, me, user, post);
}

async function removeComment(organizationId, user, id, commentId) {
  const post = await visiblePost(organizationId, user, id);
  const row = await findComment(organizationId, id, commentId);
  if (!toComment(row, null, user, post).canDelete) fail("You can only delete your own comments.", 403);
  await prisma.announcementComment.deleteMany({ where: { id: commentId, organizationId } });
  return { success: true };
}

async function setCommentLike(organizationId, user, id, commentId, liked) {
  if (typeof liked !== "boolean") fail("liked must be true or false.");
  await visiblePost(organizationId, user, id);
  await findComment(organizationId, id, commentId);
  if (liked) {
    await prisma.announcementCommentReaction.createMany({
      data: [{ organizationId, commentId, userId: user.id }],
      skipDuplicates: true,
    });
  } else {
    await prisma.announcementCommentReaction.deleteMany({ where: { organizationId, commentId, userId: user.id } });
  }
  return { liked, likeCount: await prisma.announcementCommentReaction.count({ where: { organizationId, commentId } }) };
}

module.exports = { attach, likes, setLike, comments, addComment, removeComment, setCommentLike };
