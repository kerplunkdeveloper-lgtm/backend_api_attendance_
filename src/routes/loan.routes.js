const express = require("express");
const loanController = require("../controllers/loan.controller");
const {
  authenticate,
  authorizeRoles,
} = require("../middleware/auth.middleware");

const REVIEWERS = ["SUPER_ADMIN", "COMPANY_ADMIN", "FINANCE_PAYROLL_ADMIN", "MANAGER", "HR"];

const router = express.Router();
router.use(authenticate);
router.get("/", loanController.list);
router.post("/", loanController.apply);
// Monthly and yearly totals. Employees get their own; reviewers get what their role may see.
router.get("/overview", loanController.overview);
// Who has taken what: reviewers only.
router.get("/employees", authorizeRoles(...REVIEWERS), loanController.employees);
router.get("/employees/:employeeId", authorizeRoles(...REVIEWERS), loanController.employeeHistory);
router.put("/:id/review", authorizeRoles(...REVIEWERS), loanController.review);
module.exports = router;
