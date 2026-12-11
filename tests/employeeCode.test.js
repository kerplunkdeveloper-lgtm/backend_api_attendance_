const test = require("node:test");
const assert = require("node:assert/strict");
const { getNextEmployeeCode, prefixForRole, organizationPrefix } = require("../src/utils/employeeCode");

const db = (codes) => ({
  employee: {
    findMany: async () => codes.map((employeeCode) => ({ employeeCode })),
  },
});

test("uses one company-wide sequence for HR and employees", async () => {
  assert.equal(prefixForRole("MANAGER"), "HR");
  assert.equal(organizationPrefix("Kerplunk Media"), "KM");
  assert.equal(organizationPrefix("SS Solutions"), "SS");
  assert.equal(await getNextEmployeeCode("org-1", db(["KM001", "KM-HR-002", "KM003"]), "MANAGER", "Kerplunk Media"), "KM004");
  assert.equal(await getNextEmployeeCode("org-1", db(["KM001", "KM-HR-002", "KM003"]), "EMPLOYEE", "Kerplunk Media"), "KM004");
});

test("does not allocate employee codes to company admins", async () => {
  assert.equal(prefixForRole("COMPANY_ADMIN"), "ADM");
  assert.equal(await getNextEmployeeCode("org-1", db([]), "COMPANY_ADMIN", "WorkPulse"), null);
});

const dbWithDates = (rows) => ({ employee: { findMany: async () => rows } });

test("a joining date places the code after earlier joiners, in the first free slot", async () => {
  const rows = [
    { employeeCode: "KM001", dateOfJoining: "2024-01-10" },
    { employeeCode: "KM003", dateOfJoining: "2025-06-01" },
  ];
  assert.equal(await getNextEmployeeCode("org-1", dbWithDates(rows), "EMPLOYEE", "Kerplunk Media", "2024-03-01"), "KM002");
});

test("with no free slot, or no joining date, the code goes to the end", async () => {
  const rows = [
    { employeeCode: "KM001", dateOfJoining: "2024-01-10" },
    { employeeCode: "KM002", dateOfJoining: "2025-06-01" },
  ];
  assert.equal(await getNextEmployeeCode("org-1", dbWithDates(rows), "EMPLOYEE", "Kerplunk Media", "2024-03-01"), "KM003");
  assert.equal(await getNextEmployeeCode("org-1", dbWithDates(rows), "EMPLOYEE", "Kerplunk Media"), "KM003");
});

test("someone who joined later does not push the code ahead of earlier joiners", async () => {
  const rows = [{ employeeCode: "KM001", dateOfJoining: "2026-01-01" }];
  assert.equal(await getNextEmployeeCode("org-1", dbWithDates(rows), "EMPLOYEE", "Kerplunk Media", "2025-01-01"), "KM002");
});

test("preserves the existing numeric width, so JK89 becomes JK90", async () => {
  const rows = [{ employeeCode: "JK89", dateOfJoining: "2026-01-01" }];
  assert.equal(await getNextEmployeeCode("org-1", dbWithDates(rows), "EMPLOYEE", "JK", "2026-02-01"), "JK90");
});

test("continues the company's own prefix and last number instead of restarting under a new prefix", async () => {
  // Company name would give "CL", but every existing code is EM0xx: the next one is EM092, not CL001.
  const rows = [{ employeeCode: "EM089" }, { employeeCode: "EM090" }, { employeeCode: "EM091" }];
  assert.equal(await getNextEmployeeCode("org-1", dbWithDates(rows), "EMPLOYEE", "Clocked"), "EM092");
});

test("keeps the name-based prefix when some codes already use it", async () => {
  const rows = [{ employeeCode: "KM001" }, { employeeCode: "EM050" }, { employeeCode: "KM002" }];
  assert.equal(await getNextEmployeeCode("org-1", dbWithDates(rows), "EMPLOYEE", "Kerplunk Media"), "KM003");
});

test("follows the most common prefix when several differ from the name", async () => {
  const rows = [{ employeeCode: "EM010" }, { employeeCode: "EM011" }, { employeeCode: "XY099" }];
  assert.equal(await getNextEmployeeCode("org-1", dbWithDates(rows), "EMPLOYEE", "Clocked"), "EM012");
});

test("ignores one-off codes like DUMMY and timestamp codes when finding the last number", async () => {
  const rows = [{ employeeCode: "DUMMY" }, { employeeCode: "KM091" }, { employeeCode: "KM519622" }];
  assert.equal(await getNextEmployeeCode("org-1", dbWithDates(rows), "EMPLOYEE", "Kerplunk Media"), "KM092");
});

test("a brand-new company starts at 001 with its name prefix", async () => {
  assert.equal(await getNextEmployeeCode("org-1", dbWithDates([]), "EMPLOYEE", "Clocked"), "CL001");
});

test("without a joining date the code follows the last number, even when earlier numbers are free", async () => {
  // KM084 is unused, but a plain "next code" must be last + 1, not the first gap.
  const rows = [{ employeeCode: "KM083" }, { employeeCode: "KM085" }, { employeeCode: "KM091" }, { employeeCode: "KM092" }];
  assert.equal(await getNextEmployeeCode("org-1", dbWithDates(rows), "EMPLOYEE", "Kerplunk Media"), "KM093");
});

test("a joining date today also lands after the last number", async () => {
  const rows = [
    { employeeCode: "KM083", dateOfJoining: "2026-09-01" },
    { employeeCode: "KM085", dateOfJoining: "2026-09-07" },
    { employeeCode: "KM092", dateOfJoining: "2026-12-11" },
  ];
  assert.equal(await getNextEmployeeCode("org-1", dbWithDates(rows), "EMPLOYEE", "Kerplunk Media", "2026-12-11"), "KM093");
});
