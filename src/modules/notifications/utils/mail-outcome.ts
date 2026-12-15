const smtpErrorCodes: ReadonlySet<string> = new Set([
  "EABORT", "EAUTH", "ECONNECTION", "ECONNREFUSED", "ECONNRESET", "EDNS",
  "EENVELOPE", "EMESSAGE", "ESOCKET", "ETIMEDOUT", "ETLS",
]);

export function safeMailError(error: unknown) {
  if (typeof error !== "object" || error === null) return { code: "UNKNOWN" };
  const reportedCode = "code" in error ? error.code : undefined;
  const responseCode = "responseCode" in error ? error.responseCode : undefined;
  const code = typeof reportedCode === "string" && smtpErrorCodes.has(reportedCode)
    ? reportedCode
    : "UNKNOWN";
  return {
    code,
    ...(typeof responseCode === "number" && Number.isInteger(responseCode) &&
      responseCode >= 400 && responseCode < 600 && { responseCode }),
  };
}

export function confirmedMailFailure(error: unknown) {
  if (typeof error !== "object" || error === null) return false;
  if ("code" in error && error.code === "EABORT") return false;
  if (
    "timeoutType" in error &&
    (error.timeoutType === "CONNECT_TIMEOUT" ||
      error.timeoutType === "GREETING_TIMEOUT" ||
      error.timeoutType === "UPGRADE_TIMEOUT")
  )
    return true;
  if ("originalCode" in error && error.originalCode === "ECONNREFUSED")
    return true;
  if (
    "code" in error &&
    (error.code === "EDNS" || error.code === "ECONNREFUSED")
  )
    return true;
  // A connection-level close can happen while waiting for the final DATA reply.
  if ("command" in error && error.command === "CONN") return false;
  if (!("responseCode" in error) || typeof error.responseCode !== "number")
    return false;
  return (
    Number.isInteger(error.responseCode) &&
    error.responseCode >= 400 &&
    error.responseCode < 600
  );
}
