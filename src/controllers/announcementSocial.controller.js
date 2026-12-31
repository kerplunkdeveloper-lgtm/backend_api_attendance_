const social = require("../services/announcement-social.service");
const { sendControllerError } = require("../utils/controllerError");

const handle = (fn, status = 200) => async (req, res) => {
  try {
    const data = await fn(req.user.organizationId, req.user, req);
    return res.status(status).json({ success: true, data });
  } catch (err) {
    return sendControllerError(res, err);
  }
};

module.exports = {
  likes: handle((org, user, req) => social.likes(org, user, req.params.id)),
  setLike: handle((org, user, req) => social.setLike(org, user, req.params.id, req.body?.liked)),
  comments: handle((org, user, req) => social.comments(org, user, req.params.id)),
  addComment: handle((org, user, req) => social.addComment(org, user, req.params.id, req.body?.body, req.body?.parentId), 201),
  removeComment: handle((org, user, req) => social.removeComment(org, user, req.params.id, req.params.commentId)),
  setCommentLike: handle((org, user, req) => social.setCommentLike(org, user, req.params.id, req.params.commentId, req.body?.liked)),
};
