/**
 * Shared guard for the explicit disposable MySQL suites.
 * Validate before either Prisma or a standalone trigger connection can be opened.
 */
export function isolatedTestDatabaseUrl(
  value: string | undefined,
  environmentVariable: string,
  databasePrefix: string,
): string {
  if (!value) {
    throw new Error(
      `${environmentVariable} must select an isolated migrated local test database.`,
    );
  }
  const escapedPrefix = databasePrefix.replace(/\W/g, "\\$&");
  try {
    const url = new URL(value);
    if (
      url.protocol !== "mysql:" ||
      !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      !new RegExp(`^/${escapedPrefix}[a-z0-9_]+$`).test(url.pathname) ||
      url.search !== "" ||
      url.hash !== ""
    ) throw new Error("Database URL is not an isolated loopback test database.");
    return value;
  } catch {
    // Never include a credential-bearing URL or parser error in test-runner output.
    throw new Error("Refusing a non-local, non-test or query-configured database.");
  }
}
