/** Pure rules for break/lunch overdue alerts. */

/** Minutes past the day's remaining allowance; negative while time is still left. */
const pauseOverdueMinutes = ({ startedAt, now, allowanceMinutes, usedMinutes = 0 }) => {
  const remaining = Math.max(0, Number(allowanceMinutes) - Number(usedMinutes || 0));
  return (new Date(now).getTime() - new Date(startedAt).getTime()) / 60000 - remaining;
};

/**
 * Which alert is due: 0 = time is up, 1..maxReminders = repeats, null = nothing yet.
 * Only the latest due stage is returned, so a restarted server does not send a burst.
 */
const overdueStage = ({ overdueMinutes, repeatMinutes, maxReminders }) => {
  if (overdueMinutes < 0) return null;
  const repeat = Number(repeatMinutes);
  if (!(repeat > 0)) return 0;
  return Math.min(Math.floor(overdueMinutes / repeat), Math.max(0, Number(maxReminders) || 0));
};

module.exports = { pauseOverdueMinutes, overdueStage };
