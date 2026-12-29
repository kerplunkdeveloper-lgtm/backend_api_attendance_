// Deleted and rehired accounts have their login email moved to a placeholder address so the real one
// can be reused. The placeholder is internal and must never reach the screen.
const PLACEHOLDER_DOMAIN = "@deleted.workpulse.local";

const hideReleasedEmail = (key, value) =>
  typeof value === "string" && value.endsWith(PLACEHOLDER_DOMAIN) ? "" : value;

module.exports = { hideReleasedEmail };
