const COMMON_CODE_PATTERN = /^([A-Z]{2,8})(\d+)$/i;
const LEGACY_PREFIXED_CODE_PATTERN = /^([A-Z0-9]{2,8})-(?:EMP|HR|ADM)-(\d+)$/i;

const prefixForRole = (role) => {
  switch (String(role || "EMPLOYEE").trim().toUpperCase()) {
    case "MANAGER":
    case "HR":
      return "HR";
    case "COMPANY_ADMIN":
    case "SUPER_ADMIN":
      return "ADM";
    case "FINANCE_PAYROLL_ADMIN":
      return "FIN";
    case "DEPARTMENT_MANAGER":
      return "DM";
    case "TEAM_LEADER":
      return "TL";
    default:
      return "EMP";
  }
};

const organizationPrefix = (organizationName) => {
  const words = String(organizationName || "Clocked")
    .trim()
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
  const singleWord = words[0] || "WP";
  const camelInitials = singleWord.match(/[A-Z]/g);
  const prefix = words.length > 1
    ? words.slice(0, 3).map((word) => word[0]).join("")
    : camelInitials && camelInitials.length > 1
      ? camelInitials.slice(0, 2).join("")
      : singleWord.slice(0, 2);
  return (prefix || "WP").toUpperCase();
};

/**
 * Parses a code into its prefix and number, or null when it is not a normal sequence code.
 * Legacy timestamp codes (six or more digits) and one-off codes such as "DUMMY" are ignored.
 */
const parseCode = (value) => {
  const text = String(value || "").trim();
  const match = text.match(COMMON_CODE_PATTERN) || text.match(LEGACY_PREFIXED_CODE_PATTERN);
  if (!match) return null;
  const number = Number(match[2]);
  if (!Number.isInteger(number) || number < 1 || number > 99999) return null;
  return { prefix: match[1].toUpperCase(), number, width: String(match[2]).length };
};

/**
 * The prefix to continue with. Normally it comes from the company name, but a company that already has
 * numbered codes under another prefix (renamed company, imported "EM091"-style codes) keeps counting from
 * those instead of restarting at 001 under a new prefix.
 */
const resolvePrefix = (employees, namePrefix) => {
  const counts = new Map();
  for (const employee of employees) {
    const parsed = parseCode(employee.employeeCode);
    if (parsed) counts.set(parsed.prefix, (counts.get(parsed.prefix) || 0) + 1);
  }
  if (!counts.size || counts.has(namePrefix)) return namePrefix;
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0];
};

/**
 * Returns the next human-friendly employee code for one organization.
 * Legacy timestamp codes (six or more digits) are ignored so they do not
 * permanently pollute the sequence with values such as EMP-519622.
 *
 * With a joining date the number follows joining order: the code lands after everyone who joined on or
 * before that date, in the first free slot. Existing codes are never renamed (they are login IDs), so when
 * no slot is free the code goes to the end of the sequence.
 */
const getNextEmployeeCode = async (organizationId, db, role = "EMPLOYEE", organizationName = "Clocked", joiningDate = null) => {
  if (["COMPANY_ADMIN", "SUPER_ADMIN"].includes(String(role || "").trim().toUpperCase())) return null;
  const employees = await db.employee.findMany({
    where: { organizationId },
    select: { employeeCode: true, dateOfJoining: true },
  });
  const companyPrefix = resolvePrefix(employees, organizationPrefix(organizationName));
  const joinTime = joiningDate ? new Date(joiningDate).getTime() : NaN;
  let floor = 0;

  const used = new Set();
  let highest = 0;
  let sequenceWidth = 0;
  for (const employee of employees) {
    const parsed = parseCode(employee.employeeCode);
    if (!parsed || parsed.prefix !== companyPrefix) continue;
    const number = parsed.number;
    used.add(number);
    highest = Math.max(highest, number);
    // Keep the organization's established format. For example, JK89 -> JK90
    // while a company already using three digits continues with JK090.
    sequenceWidth = Math.max(sequenceWidth, parsed.width);
    const joined = employee.dateOfJoining ? new Date(employee.dateOfJoining).getTime() : NaN;
    if (!Number.isNaN(joinTime) && !Number.isNaN(joined) && joined <= joinTime) floor = Math.max(floor, number);
  }

  // No joining date: continue after the last number. With one: take the first free slot after everyone who joined by then.
  let next = Number.isNaN(joinTime) ? highest + 1 : floor + 1;
  while (used.has(next)) next += 1;
  return `${companyPrefix}${String(next).padStart(sequenceWidth || 3, "0")}`;
};

module.exports = { getNextEmployeeCode, prefixForRole, organizationPrefix };
