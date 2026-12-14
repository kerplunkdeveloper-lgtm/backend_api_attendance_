/** Title prefixes of the notices the system generates itself, one per person per day. */
const BIRTHDAY_PREFIX = "Birthday today:";
const ANNIVERSARY_PREFIX = "Work anniversary today:";

/**
 * Stored in `createdByUserId` when an admin deletes a generated celebration. The row has to
 * survive until it expires, otherwise the next refresh would recreate it and notify everyone again.
 */
const DISMISSED_AUTHOR = "system:dismissed";

const isGeneratedCelebration = (row) =>
  !row.createdByUserId &&
  (String(row.title).startsWith(BIRTHDAY_PREFIX) || String(row.title).startsWith(ANNIVERSARY_PREFIX));

/** "Asha", "Asha and Ben", "Asha, Ben and Chris", "Asha, Ben, Chris and 4 others". */
const joinNames = (names, max = 3) => {
  if (names.length <= 1) return names[0] || "";
  if (names.length > max) return `${names.slice(0, max).join(", ")} and ${names.length - max} others`;
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
};

module.exports = { BIRTHDAY_PREFIX, ANNIVERSARY_PREFIX, DISMISSED_AUTHOR, isGeneratedCelebration, joinNames };
