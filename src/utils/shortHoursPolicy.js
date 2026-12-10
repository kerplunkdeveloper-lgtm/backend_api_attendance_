/**
 * Short-hours pay tiers.
 *
 * A tier says "worked at least `minMinutes` -> earn `payPercent` % of the day".
 * Example for an 8 hour shift:  >= 8h full day (always), >= 4h 50%, below 4h 0%.
 */

const MAX_MINUTES = 1440;

const fail = (message) => {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
};

/** Validates and returns tiers sorted from the highest minimum to the lowest. */
const normalizeTiers = (value) => {
  if (!Array.isArray(value) || value.length === 0) throw fail("Add at least one pay tier.");
  if (value.length > 12) throw fail("A policy can have at most 12 tiers.");
  const tiers = value.map((tier, index) => {
    const minMinutes = Number(tier?.minMinutes);
    const payPercent = Number(tier?.payPercent);
    if (!Number.isInteger(minMinutes) || minMinutes < 0 || minMinutes > MAX_MINUTES) throw fail(`Tier ${index + 1}: hours worked must be between 0 and 24.`);
    if (!Number.isFinite(payPercent) || payPercent < 0 || payPercent > 100) throw fail(`Tier ${index + 1}: pay must be between 0% and 100%.`);
    return { minMinutes, payPercent: Math.round(payPercent * 100) / 100 };
  });
  const sorted = [...tiers].sort((a, b) => b.minMinutes - a.minMinutes);
  for (let i = 0; i < sorted.length; i += 1) {
    if (i > 0 && sorted[i].minMinutes === sorted[i - 1].minMinutes) throw fail("Two tiers have the same hours worked.");
    // Working more hours must never pay less than working fewer hours.
    if (i > 0 && sorted[i].payPercent > sorted[i - 1].payPercent) throw fail("More hours worked cannot pay less than fewer hours. Check the pay percentages.");
  }
  return sorted;
};

/** Fraction of the day's salary earned (0..1). Working the full target always earns the full day. */
const payFractionFor = (workedMinutes, requiredMinutes, tiers) => {
  const worked = Math.max(0, Number(workedMinutes) || 0);
  if (requiredMinutes > 0 && worked >= requiredMinutes) return 1;
  const tier = [...(tiers || [])].sort((a, b) => b.minMinutes - a.minMinutes).find((item) => worked >= item.minMinutes);
  return tier ? Math.min(1, Math.max(0, tier.payPercent / 100)) : 0;
};

/** The active policy covering a YYYY-MM-DD date, or null. The latest start date wins if ranges ever overlap. */
const policyForDate = (policies, dateKey) => {
  const matches = (policies || []).filter((policy) => policy.isActive !== false
    && policy.effectiveFrom <= dateKey
    && (!policy.effectiveTo || dateKey <= policy.effectiveTo));
  if (!matches.length) return null;
  return matches.sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? 1 : -1))[0];
};

const rangesOverlap = (aFrom, aTo, bFrom, bTo) => aFrom <= (bTo || "9999-12-31") && bFrom <= (aTo || "9999-12-31");

module.exports = { normalizeTiers, payFractionFor, policyForDate, rangesOverlap };
