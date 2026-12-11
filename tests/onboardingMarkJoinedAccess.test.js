const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { installModule } = require("./helpers/mockPrisma");

let calls;
installModule(require.resolve("../src/services/onboarding.service"), {
  adminApproveAndActivate: async (...args) => {
    calls.push(args);
    return { employee: { id: "e1" }, temporaryPassword: "Temp#1234", user: { id: "u1" } };
  },
});

const controller = require("../src/controllers/onboarding.controller");

const run = async (role, body) => {
  let payload;
  const res = { status: () => ({ json: (value) => { payload = value; } }) };
  await controller.markJoined({ user: { id: "actor", organizationId: "org-1", role }, params: { id: "c1" }, body }, res, (error) => { throw error; });
  return payload;
};

beforeEach(() => { calls = []; });

describe("marking a candidate as joined", () => {
  it("lets HR do it, but ignores any role, password or code HR sends", async () => {
    const result = await run("HR", { role: "COMPANY_ADMIN", initialPassword: "x", employeeCode: "EMP-1", actualJoiningDate: "2026-12-11", adminNotes: "ok" });
    const input = calls[0][3];
    assert.equal(input.actorRole, "HR");
    assert.equal(input.role, undefined);
    assert.equal(input.initialPassword, undefined);
    assert.equal(input.employeeCode, undefined);
    assert.equal(input.actualJoiningDate, "2026-12-11");
    assert.equal(result.data.temporaryPassword, undefined);
  });

  it("keeps the full set of options and the temporary password for an admin", async () => {
    const result = await run("COMPANY_ADMIN", { role: "MANAGER", employeeCode: "EMP-9" });
    const input = calls[0][3];
    assert.equal(input.role, "MANAGER");
    assert.equal(input.employeeCode, "EMP-9");
    assert.equal(result.data.temporaryPassword, "Temp#1234");
  });

  it("is open to HR and managers on the route, as well as admins", () => {
    const routes = fs.readFileSync(path.join(__dirname, "../src/routes/onboarding.routes.js"), "utf8");
    const block = routes.slice(routes.indexOf('"/:id/mark-joined"'));
    const roles = block.slice(0, block.indexOf(")")).match(/"[A-Z_]+"/g);
    assert.deepEqual(roles, ['"SUPER_ADMIN"', '"COMPANY_ADMIN"', '"MANAGER"', '"HR"']);
  });
});
