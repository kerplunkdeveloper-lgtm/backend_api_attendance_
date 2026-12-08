/**
 * Notifications store only text, so the person one is about is found from the
 * employee code in brackets, or the full name the message starts with.
 */
const fullName = (employee) => `${employee.firstName || ""} ${employee.lastName || ""}`.trim();

const findActor = (message, employees) => {
  const text = String(message || "");
  const byCode = employees.find((e) => e.employeeCode && text.includes(`(${e.employeeCode})`));
  if (byCode) return byCode;
  const lower = text.toLowerCase();
  const matches = employees.filter((e) => {
    const name = fullName(e).toLowerCase();
    return name && lower.startsWith(`${name} `);
  });
  const longest = Math.max(0, ...matches.map((e) => fullName(e).length));
  const best = matches.filter((e) => fullName(e).length === longest);
  // Two people with the same name: show no photo rather than the wrong one.
  return best.length === 1 ? best[0] : null;
};

const toActor = (employee) => ({
  name: fullName(employee),
  avatarUrl: employee.avatarStorageKey || employee.user?.avatarStorageKey
    ? `/api/employees/${encodeURIComponent(employee.id)}/avatar-file`
    : employee.avatarUrl || employee.user?.avatarUrl || null,
});

module.exports = { findActor, toActor };
