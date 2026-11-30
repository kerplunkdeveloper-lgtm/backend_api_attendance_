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
  const companyPrefix = organizationPrefix(organizationName);
  const employees = await db.employee.findMany({
    where: { organizationId },
    select: { employeeCode: true, dateOfJoining: true },
  });
  const joinTime = joiningDate ? new Date(joiningDate).getTime() : NaN;
  let floor = 0;

  const used = new Set();
  let highest = 0;
  let sequenceWidth = 0;
  for (const employee of employees) {
    const value = String(employee.employeeCode || "").trim();
    const match = value.match(COMMON_CODE_PATTERN) || value.match(LEGACY_PREFIXED_CODE_PATTERN);
    if (!match || match[1].toUpperCase() !== companyPrefix) continue;
    const number = Number(match[2]);
    if (!Number.isInteger(number) || number < 1 || number > 99999) continue;
    used.add(number);
    highest = Math.max(highest, number);
    // Keep the organization's established format. For example, JK89 -> JK90
    // while a company already using three digits continues with JK090.
    sequenceWidth = Math.max(sequenceWidth, String(match[2]).length);
    const joined = employee.dateOfJoining ? new Date(employee.dateOfJoining).getTime() : NaN;
    if (!Number.isNaN(joinTime) && !Number.isNaN(joined) && joined <= joinTime) floor = Math.max(floor, number);
  }

  let next = floor + 1;
  while (used.has(next)) next += 1;
  return `${companyPrefix}${String(next).padStart(sequenceWidth || 3, "0")}`;
};

module.exports = { getNextEmployeeCode, prefixForRole, organizationPrefix };
