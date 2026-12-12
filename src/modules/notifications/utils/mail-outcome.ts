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
