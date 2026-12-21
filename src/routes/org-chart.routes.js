const express = require("express");
const controller = require("../controllers/org-chart.controller");
const { authenticate, authorizeRoles } = require("../middleware/auth.middleware");

const router = express.Router();
router.use(authenticate);

// Everyone signed in can see the company chart; only these roles can change it.
const EDITORS = ["SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"];

router.get("/", controller.list);
router.post("/", authorizeRoles(...EDITORS), controller.create);
router.put("/:id", authorizeRoles(...EDITORS), controller.update);
router.delete("/:id", authorizeRoles(...EDITORS), controller.remove);

module.exports = router;
