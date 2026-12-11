const express = require("express");
const controller = require("../controllers/travel-allowance.controller");
const { authenticate, authorizeRoles } = require("../middleware/auth.middleware");

const router = express.Router();
router.use(authenticate);

router.get("/locations", controller.locations);
router.put("/locations", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"), controller.saveLocations);
router.post("/locations", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"), controller.createLocation);
router.patch("/locations/:locationId", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"), controller.updateLocation);
router.delete("/locations/:locationId", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"), controller.removeLocation);
router.get("/preview", controller.preview);
router.post("/", controller.create);
router.get("/my", controller.mine);
router.get("/", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"), controller.list);
router.patch("/:id/complete", controller.complete);
router.patch("/:id/review", authorizeRoles("SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"), controller.review);

module.exports = router;
