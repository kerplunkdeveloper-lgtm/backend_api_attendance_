const service = require("../services/company-request.service");

const handle = (action) => async (req, res) => {
  try {
    const data = await action(req);
    return res.status(req.method === "POST" && data?.__created ? 201 : 200).json({ success: true, data: data?.__created ? data.value : data });
  } catch (error) {
    const status = error.statusCode || 500;
    if (status >= 500) console.error("[company-requests]", error);
    // 503 is only ever thrown deliberately with a user-safe message (storage unavailable).
    const exposeMessage = status < 500 || status === 503;
    return res.status(status).json({
      success: false,
      message: exposeMessage ? error.message : "Something went wrong. Please try again.",
    });
  }
};

const orgOf = (req) => req.user.organizationId;

module.exports = {
  meta: handle((req) => service.meta(orgOf(req), req.user)),
  create: handle(async (req) => ({ __created: true, value: await service.create(orgOf(req), req.user, req.body || {}, req.file || null) })),
  referenceImage: async (req, res) => {
    try {
      const file = await service.getReferenceImage(orgOf(req), req.user, req.params.id);
      res.setHeader("Content-Type", file.contentType);
      res.setHeader("Content-Disposition", "inline");
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      return res.status(200).send(file.buffer);
    } catch (error) {
      const status = error.statusCode || 500;
      return res.status(status).json({ success: false, message: status >= 500 ? "The photo could not be loaded." : error.message });
    }
  },
  list: handle((req) => service.list(orgOf(req), req.user, { scope: req.query.scope === "mine" ? "mine" : "all" })),
  get: handle((req) => service.get(orgOf(req), req.user, req.params.id)),
  decide: handle((req) => service.decide(orgOf(req), req.user, req.params.id, req.body || {})),
  plan: handle((req) => service.plan(orgOf(req), req.user, req.params.id, req.body || {})),
  advance: handle((req) => service.advance(orgOf(req), req.user, req.params.id, req.body || {})),
  cancel: handle((req) => service.cancel(orgOf(req), req.user, req.params.id, req.body || {})),
  summary: handle((req) => service.summary(orgOf(req), req.user)),
  setBudget: handle((req) => service.setBudget(orgOf(req), req.user, (req.body || {}).monthlyBudget)),
};
