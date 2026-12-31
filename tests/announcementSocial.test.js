const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma, installModule } = require("./helpers/mockPrisma");

let posts;
let reactions;
let comments;
let commentLikes;
let sent;
let employees;

const match = (row, where) => Object.entries(where).every(([key, value]) => (value?.in ? value.in.includes(row[key]) : row[key] === value));

mockPrisma({
  employee: { findMany: async () => employees },
  announcement: { findFirst: async ({ where }) => posts.find((r) => match(r, where)) || null },
  announcementReaction: {
    findMany: async ({ where }) => reactions.filter((r) => match(r, where)),
    createMany: async ({ data }) => {
      for (const row of data) {
        if (!reactions.some((r) => r.announcementId === row.announcementId && r.userId === row.userId)) reactions.push(row);
      }
    },
    deleteMany: async ({ where }) => { reactions = reactions.filter((r) => !match(r, where)); },
    count: async ({ where }) => reactions.filter((r) => match(r, where)).length,
  },
  announcementComment: {
    findMany: async ({ where }) => comments.filter((r) => match(r, where)).reverse(),
    findFirst: async ({ where }) => comments.find((r) => match(r, where)) || null,
    create: async ({ data }) => {
      const row = { id: `c${comments.length + 1}`, createdAt: new Date(), ...data };
      comments.push(row);
      return row;
    },
    deleteMany: async ({ where }) => { comments = comments.filter((r) => !match(r, where)); },
    groupBy: async ({ where }) => {
      const rows = comments.filter((r) => match(r, where));
      return rows.length ? [{ announcementId: "p1", _count: { _all: rows.length } }] : [];
    },
  },
  announcementCommentReaction: {
    findMany: async ({ where }) => commentLikes.filter((r) => match(r, where)),
    createMany: async ({ data }) => {
      for (const row of data) {
        if (!commentLikes.some((r) => r.commentId === row.commentId && r.userId === row.userId)) commentLikes.push(row);
      }
    },
    deleteMany: async ({ where }) => { commentLikes = commentLikes.filter((r) => !match(r, where)); },
    count: async ({ where }) => commentLikes.filter((r) => match(r, where)).length,
  },
  user: {
    findMany: async ({ where }) => where.id.in.map((id) => ({ id, role: "EMPLOYEE", employee: { id: `e-${id}`, firstName: id, avatarStorageKey: "k" } })),
  },
});
installModule(require.resolve("../src/services/notification-delivery.service"), {
  createMany: async ({ data }) => { sent.push(...data); },
});

const social = require("../src/services/announcement-social.service");

const asha = { id: "asha", role: "EMPLOYEE" };
const ben = { id: "ben", role: "EMPLOYEE" };
const admin = { id: "boss", role: "COMPANY_ADMIN" };

beforeEach(() => {
  posts = [
    { id: "p1", organizationId: "org-1", title: "Townhall", createdByUserId: "hr", expiresAt: null },
    { id: "old", organizationId: "org-1", title: "Old", createdByUserId: "hr", expiresAt: new Date("2020-01-01") },
  ];
  reactions = [];
  comments = [];
  commentLikes = [];
  sent = [];
  employees = [];
});

describe("likes", () => {
  it("counts each person once and can be undone", async () => {
    await social.setLike("org-1", asha, "p1", true);
    assert.equal((await social.setLike("org-1", asha, "p1", true)).likeCount, 1);
    const [post] = await social.attach("org-1", asha, [posts[0]]);
    assert.equal(post.likedByMe, true);
    assert.equal(post.likers[0].photoUrl, "/api/employees/e-asha/avatar-file");
    assert.equal((await social.setLike("org-1", asha, "p1", false)).likeCount, 0);
  });

  it("is refused for another company's post and for an employee on an expired one", async () => {
    await assert.rejects(social.setLike("org-2", asha, "p1", true), { statusCode: 404 });
    await assert.rejects(social.setLike("org-1", asha, "old", true), { statusCode: 404 });
  });
});

describe("comments", () => {
  it("trims, limits length and tells the person who posted", async () => {
    await assert.rejects(social.addComment("org-1", asha, "p1", "   "), { statusCode: 400 });
    await assert.rejects(social.addComment("org-1", asha, "p1", "x".repeat(501)), { statusCode: 400 });
    const comment = await social.addComment("org-1", asha, "p1", "  Congrats  ");
    assert.equal(comment.body, "Congrats");
    assert.equal(sent[0].userId, "hr");
  });

  it("can be deleted by its author or an admin, not by a colleague", async () => {
    await social.addComment("org-1", asha, "p1", "One");
    await social.addComment("org-1", asha, "p1", "Two");
    await assert.rejects(social.removeComment("org-1", ben, "p1", "c1"), { statusCode: 403 });
    await social.removeComment("org-1", asha, "p1", "c1");
    await social.removeComment("org-1", admin, "p1", "c2");
    assert.equal(comments.length, 0);
  });
});

describe("replies and comment likes", () => {
  it("keeps replies one level deep and tells the person replied to", async () => {
    const first = await social.addComment("org-1", asha, "p1", "Congrats");
    const reply = await social.addComment("org-1", ben, "p1", "Same", first.id);
    sent.length = 0;
    const nested = await social.addComment("org-1", asha, "p1", "Thanks", reply.id);
    assert.equal(nested.parentId, first.id);
    assert.deepEqual(sent.map((n) => [n.userId, n.title]), [["ben", "New reply to your comment"], ["hr", "New comment"]]);
    await assert.rejects(social.addComment("org-1", asha, "p1", "Hi", "nope"), { statusCode: 404 });
  });

  it("counts each person's comment like once and can be undone", async () => {
    const { id } = await social.addComment("org-1", asha, "p1", "Congrats");
    await social.setCommentLike("org-1", ben, "p1", id, true);
    assert.equal((await social.setCommentLike("org-1", ben, "p1", id, true)).likeCount, 1);
    const [comment] = await social.comments("org-1", ben, "p1");
    assert.equal(comment.likedByMe, true);
    assert.equal((await social.setCommentLike("org-1", ben, "p1", id, false)).likeCount, 0);
    await assert.rejects(social.setCommentLike("org-2", ben, "p1", id, true), { statusCode: 404 });
  });
});

describe("comments on a celebration", () => {
  const born = (value) => ({ userId: value.id, firstName: "Dee", lastName: "R", dateOfBirth: new Date(value.date), dateOfJoining: null });

  it("notify the person being celebrated, picking the right one of two namesakes", async () => {
    posts.push({ id: "b1", organizationId: "org-1", title: "Birthday today: Dee R", createdByUserId: null, createdAt: new Date("2026-12-29T04:00:00Z"), expiresAt: null });
    employees = [born({ id: "dee", date: "1995-12-29" }), born({ id: "other-dee", date: "1990-03-02" })];
    await social.addComment("org-1", asha, "b1", "Happy birthday");
    assert.deepEqual(sent.map((n) => n.userId), ["dee"]);
    assert.equal(sent[0].title, "New comment on your birthday post");
  });

  it("do not notify people about their own comment", async () => {
    posts.push({ id: "w1", organizationId: "org-1", title: "Welcome Dee R to the team!", createdByUserId: null, createdAt: new Date(), expiresAt: null });
    employees = [born({ id: "asha", date: "1995-01-01" })];
    await social.addComment("org-1", asha, "w1", "Thanks all");
    assert.equal(sent.length, 0);
  });
});
