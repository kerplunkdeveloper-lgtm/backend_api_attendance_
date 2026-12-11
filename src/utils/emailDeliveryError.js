function emailDeliveryError(delivery, fallbackMessage) {
  const limited = Number(delivery?.statusCode) === 429;
  const error = new Error(limited
    ? "Email provider rate limit reached. Please retry after the indicated delay."
    : delivery?.error || delivery?.message || fallbackMessage);
  error.statusCode = limited ? 429 : 502;
  if (limited) {
    error.code = "EMAIL_PROVIDER_RATE_LIMITED";
    const retryAfter = Number(delivery?.retryAfter);
    if (Number.isFinite(retryAfter) && retryAfter > 0) error.retryAfter = Math.ceil(retryAfter);
  }
  return error;
}

module.exports = emailDeliveryError;
