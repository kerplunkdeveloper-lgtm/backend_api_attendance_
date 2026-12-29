const express = require("express");
const controller = require("../controllers/org-chart.controller");
const { authenticate, authorizeRoles } = require("../middleware/auth.middleware");

const router = express.Router();
router.use(authenticate);

// Everyone signed in can see the company chart; only these roles can change it.
const EDITORS = ["SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"];

// Handing over a leaving manager's team changes reporting lines, so it is limited to HR and admins.
const TRANSFERRERS = ["SUPER_ADMIN", "COMPANY_ADMIN", "HR"];

router.get("/", controller.list);
router.get("/history", authorizeRoles(...EDITORS), controller.history);
router.post("/transfer", authorizeRoles(...TRANSFERRERS), controller.transfer);
router.post("/auto-arrange", authorizeRoles(...EDITORS), controller.autoArrange);
router.post("/", authorizeRoles(...EDITORS), controller.create);
router.patch("/members/:memberId", authorizeRoles(...EDITORS), controller.updateMember);
router.put("/:id", authorizeRoles(...EDITORS), controller.update);
router.delete("/:id", authorizeRoles(...EDITORS), controller.remove);

module.exports = router;
