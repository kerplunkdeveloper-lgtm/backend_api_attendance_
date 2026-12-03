const prisma = require("../config/database");
const { parsePagination, paginationMeta } = require("../utils/pagination");
const { broadcastToThread } = require("../realtime/chatWs");

const MAX_GROUP_TITLE = 80;
const MAX_GROUP_MEMBERS = 200;

const channelError = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

const presentThread = (thread) => {
  if (!thread) return thread;
  const { avatarStorageKey, ...safe } = thread;
  return {
    ...safe,
    avatarUrl: avatarStorageKey ? `/api/chat/groups/${encodeURIComponent(String(thread.id))}/avatar-file` : (thread.avatarUrl || null),
  };
};

async function getManagedChannel(organizationId, threadId) {
  const thread = await prisma.chatThread.findFirst({
    where: { id: threadId, organizationId },
    include: {
      members: {
        include: {
          user: { select: { id: true, email: true, role: true, employee: { select: { firstName: true, lastName: true, employeeCode: true, department: { select: { name: true } } } } } },
        },
      },
    },
  });
  if (!thread) throw channelError("Channel not found", 404);
  if (thread.isDirect) throw channelError("Direct messages cannot be edited or deleted", 400);
  return thread;
}

async function listThreads(organizationId, userId, query = {}) {
  const { page, limit, skip } = parsePagination(query, { defaultLimit: 100 });
  const where = { userId, thread: { organizationId } };
  const [memberships, total] = await Promise.all([
    prisma.chatMember.findMany({
      where,
      skip,
      take: limit,
      include: {
        thread: {
          include: {
            members: {
              include: { user: { select: { id: true, email: true, role: true, employee: { select: { firstName: true, lastName: true } } } } },
            },
            messages: { orderBy: { createdAt: "desc" }, take: 1 },
          },
        },
      },
      orderBy: { thread: { updatedAt: "desc" } },
    }),
    prisma.chatMember.count({ where }),
  ]);
  const records = memberships.map((m) => presentThread(m.thread));
  return { records, ...paginationMeta(total, page, limit) };
}

async function openDirect(organizationId, userId, otherUserId) {
  if (!otherUserId || otherUserId === userId) {
    const err = new Error("Pick another teammate");
    err.statusCode = 400;
    throw err;
  }
  const other = await prisma.user.findFirst({ where: { id: otherUserId, organizationId, isActive: true } });
  if (!other) {
    const err = new Error("User not found in this organization");
    err.statusCode = 404;
    throw err;
  }
  const existing = await prisma.chatThread.findFirst({
    where: {
      organizationId,
      isDirect: true,
      AND: [{ members: { some: { userId } } }, { members: { some: { userId: otherUserId } } }],
    },
    include: { members: true },
  });
  if (existing && existing.members.length === 2) return existing;

  return prisma.chatThread.create({
    data: {
      organizationId,
      isDirect: true,
      title: null,
      members: { create: [{ userId }, { userId: otherUserId }] },
    },
  });
}

async function getMessages(organizationId, userId, threadId, query = {}) {
  const member = await prisma.chatMember.findFirst({
    where: { threadId, userId, thread: { organizationId } },
  });
  if (!member) {
    const err = new Error("Not a member of this thread");
    err.statusCode = 403;
    throw err;
  }
  // Page 1 is the NEWEST page; higher pages are older history. Each page is
  // returned oldest-first so the client can render it as-is or prepend it.
  const { page, limit, skip } = parsePagination(query, { defaultLimit: 50, maxLimit: 200 });
  const where = { threadId, organizationId, ...(member.clearedAt ? { createdAt: { gt: member.clearedAt } } : {}) };
  const [newestFirst, total] = await Promise.all([
    prisma.chatMessage.findMany({
      where,
      skip,
      take: limit,
      orderBy: { createdAt: "desc" },
      include: {
        sender: { select: { id: true, email: true, employee: { select: { firstName: true, lastName: true } } } },
      },
    }),
    prisma.chatMessage.count({ where }),
  ]);
  return { records: newestFirst.reverse(), ...paginationMeta(total, page, limit) };
}

async function sendMessage(organizationId, userId, threadId, body) {
  const text = String(body || "").trim();
  if (!text) {
    const err = new Error("Message is required");
    err.statusCode = 400;
    throw err;
  }
  const member = await prisma.chatMember.findFirst({
    where: { threadId, userId, thread: { organizationId } },
  });
  if (!member) {
    const err = new Error("Not a member of this thread");
    err.statusCode = 403;
    throw err;
  }
  const message = await prisma.chatMessage.create({
    data: { organizationId, threadId, senderUserId: userId, body: text.slice(0, 4000) },
    include: {
      sender: { select: { id: true, email: true, employee: { select: { firstName: true, lastName: true } } } },
    },
  });
  await prisma.chatThread.update({ where: { id: threadId }, data: { updatedAt: new Date() } });

  // Push to live subscribers (no-op when the WebSocket gateway is not attached).
  broadcastToThread(threadId, message);

  // People who are not looking at the chat still get an alert in the bell.
  void require("./notification.service").notifyChatMessage({ organizationId, threadId, senderUserId: userId, body: text });
  return message;
}

async function deleteMessage(organizationId, userId, threadId, messageId, actorRole) {
  const member = await prisma.chatMember.findFirst({ where: { threadId, userId, thread: { organizationId } } });
  if (!member) throw channelError("Not a member of this thread", 403);
  const message = await prisma.chatMessage.findFirst({ where: { id: messageId, threadId, organizationId } });
  if (!message) throw channelError("Message not found", 404);
  const canDelete = message.senderUserId === userId || ["SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"].includes(actorRole);
  if (!canDelete) throw channelError("You can delete only your own messages", 403);
  if (message.deletedAt) return { id: message.id, deletedAt: message.deletedAt };
  const deletedAt = new Date();
  await prisma.chatMessage.update({ where: { id: message.id }, data: { body: "This message was deleted", deletedAt, deletedByUserId: userId } });
  broadcastToThread(threadId, { organizationId, action: "deleted", messageId: message.id, deletedAt });
  return { id: message.id, deletedAt };
}

async function clearChat(organizationId, userId, threadId) {
  const member = await prisma.chatMember.findFirst({ where: { threadId, userId, thread: { organizationId } } });
  if (!member) throw channelError("Not a member of this thread", 403);
  const clearedAt = new Date();
  await prisma.chatMember.update({ where: { id: member.id }, data: { clearedAt } });
  return { threadId, clearedAt };
}

async function createGroup(organizationId, userId, { title, userIds }) {
  const name = String(title || "").trim();
  if (!name) {
    const err = new Error("Group title is required");
    err.statusCode = 400;
    throw err;
  }
  if (name.length > MAX_GROUP_TITLE) {
    const err = new Error(`Group title must be ${MAX_GROUP_TITLE} characters or fewer`);
    err.statusCode = 400;
    throw err;
  }
  const ids = Array.from(new Set([userId, ...(Array.isArray(userIds) ? userIds.filter((id) => typeof id === "string") : [])]));
  if (ids.length > MAX_GROUP_MEMBERS) {
    const err = new Error(`A group can have at most ${MAX_GROUP_MEMBERS} people`);
    err.statusCode = 400;
    throw err;
  }
  const members = await prisma.user.findMany({
    where: { organizationId, isActive: true, id: { in: ids } },
    select: { id: true },
  });
  if (members.length < 2) {
    const err = new Error("Add at least one teammate");
    err.statusCode = 400;
    throw err;
  }

  // Prevent duplicate groups with identical title in the same organization
  const existingGroup = await prisma.chatThread.findFirst({
    where: {
      organizationId,
      isDirect: false,
      title: { equals: name, mode: "insensitive" },
      members: { some: { userId } },
    },
    include: { members: { include: { user: { select: { id: true, email: true } } } } },
  });

  if (existingGroup) {
    const existingMemberIds = new Set(existingGroup.members.map((m) => m.userId));
    const missingMembers = members.filter((m) => !existingMemberIds.has(m.id));
    if (missingMembers.length > 0) {
      await prisma.chatMember.createMany({
        data: missingMembers.map((m) => ({ threadId: existingGroup.id, userId: m.id })),
      });
    }
    return existingGroup;
  }

  return prisma.chatThread.create({
    data: {
      organizationId,
      isDirect: false,
      title: name,
      members: { create: members.map((m) => ({ userId: m.id })) },
    },
    include: { members: { include: { user: { select: { id: true, email: true } } } } },
  });
}

async function updateGroup(organizationId, threadId, { title }) {
  const current = await getManagedChannel(organizationId, threadId);
  const name = String(title || "").trim();
  if (!name) throw channelError("Channel name is required");
  if (name.length > MAX_GROUP_TITLE) throw channelError(`Channel name must be ${MAX_GROUP_TITLE} characters or fewer`);
  return presentThread(await prisma.chatThread.update({
    where: { id: current.id },
    data: { title: name },
    include: { members: { include: { user: { select: { id: true, email: true, role: true, employee: { select: { firstName: true, lastName: true, employeeCode: true, department: { select: { name: true } } } } } } } } },
  }));
}

async function setGroupAvatar(organizationId, threadId, uploaded) {
  await getManagedChannel(organizationId, threadId);
  const data = uploaded && typeof uploaded === "object"
    ? { avatarUrl: null, avatarStorageKey: uploaded.key }
    : { avatarUrl: uploaded, avatarStorageKey: null };
  return presentThread(await prisma.chatThread.update({ where: { id: threadId }, data }));
}

async function getGroupAvatar(organizationId, userId, threadId) {
  const member = await prisma.chatMember.findFirst({ where: { threadId, userId, thread: { organizationId } }, include: { thread: { select: { avatarStorageKey: true } } } });
  if (!member) throw channelError("Not a member of this thread", 403);
  if (!member.thread.avatarStorageKey) throw channelError("Channel avatar not found", 404);
  return member.thread.avatarStorageKey;
}

async function deleteGroup(organizationId, threadId) {
  const current = await getManagedChannel(organizationId, threadId);
  await prisma.chatThread.delete({ where: { id: current.id } });
  return { id: current.id };
}

async function listTeammates(organizationId, userId, query = {}) {
  const { page, limit, skip } = parsePagination(query, { defaultLimit: 30, maxLimit: 100 });
  const where = { organizationId, isActive: true, id: { not: userId } };
  const term = typeof query.search === "string" ? query.search.trim().slice(0, 80) : "";
  const branchId = typeof query.branchId === "string" ? query.branchId.trim() : "";
  if (branchId) where.employee = { branchId };
  if (term) {
    where.OR = [
      { email: { contains: term, mode: "insensitive" } },
      { employee: { firstName: { contains: term, mode: "insensitive" } } },
      { employee: { lastName: { contains: term, mode: "insensitive" } } },
      { employee: { employeeCode: { contains: term, mode: "insensitive" } } },
    ];
  }
  const [users, total] = await Promise.all([
    prisma.user.findMany({
      where,
      skip,
      take: limit,
      orderBy: [{ employee: { firstName: "asc" } }, { email: "asc" }],
      select: {
        id: true,
        email: true,
        role: true,
        employee: {
          select: {
            firstName: true,
            lastName: true,
            employeeCode: true,
            department: { select: { id: true, name: true } },
            branch: { select: { id: true, name: true } },
          },
        },
      },
    }),
    prisma.user.count({ where }),
  ]);
  return { records: users, ...paginationMeta(total, page, limit) };
}

module.exports = { listThreads, openDirect, createGroup, updateGroup, setGroupAvatar, getGroupAvatar, deleteGroup, getMessages, sendMessage, deleteMessage, clearChat, listTeammates };
