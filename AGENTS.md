# CafeInn BE — Agent Guidelines

## Context and scope

CafeInn serves a single acoustic cafe, covering F&B/POS, events, and study rooms. This repository owns HTTP handling, business rules, and data access. The chosen stack is Node.js, Express, strict TypeScript, Prisma, MySQL, and npm.

The repository must work when cloned independently. The parent directory is the owner's local workspace; do not depend on `../docs/`, a neighboring frontend repository, or skills installed on a personal machine. Use the business specification supplied for the task. When requirements are missing or conflicting, identify the uncertainty before implementing dependent behavior.

## Architecture

- Use a modular monolith organized by business capability: `src/modules/<module>/`. `app.ts` composes the application; `server.ts` starts and shuts down the process.
- Within a module, routes attach endpoints and middleware; controllers adapt HTTP; schemas validate input; services own business rules and transaction scope; repositories contain Prisma queries or parameterized SQL.
- Services and repositories do not receive Express `req` or `res`. Controllers write data through services. Repositories participating in one transaction must use the same transaction context.
- Write repositories around actual business operations. Add an interface only when a seam is needed for testing or substitution. Do not introduce a generic CRUD layer merely to wrap Prisma.
- Other modules call the module's public functionality rather than its internal repositories. `src/common/` holds clearly shared code; `src/config/` and `src/database/` hold their respective configuration.
- Reuse `sendMail({ to, subject, text })` from `src/modules/notifications/mail.service.ts` for email delivery. The calling feature owns message content, send timing, and failure handling.
- Use `kebab-case` for files and directories. Layer files use role suffixes where the layer exists: `.routes.ts`, `.controller.ts`, `.schema.ts`, `.service.ts`, `.repository.ts`; tests use `.test.ts`. Simple modules may keep handlers in their routes file. Use `camelCase` for functions and `PascalCase` for types.
- Create layers and files when they have an actual responsibility. Liveness does not need service/repository layers without business logic or database queries.

## HTTP and data

- Preserve the agreed frontend/backend contract: endpoints, DTOs, error codes, and semantics. Flag breaking changes in advance and update the contract definition with the implementation.
- When adding, changing, or removing an API endpoint, update its Swagger/OpenAPI definition in the matching `src/config/*-openapi.ts` file; `src/config/openapi.ts` only composes those path objects and defines health. Document parameters, request bodies, response schemas, status codes, and authentication requirements as applicable. Keep examples consistent with the implemented contract; verify the specification at `/api-docs.json` and Swagger UI at `/api-docs/`.
- Validate untrusted input at the boundary using the selected schema library. Distinguish validation, authentication, and authorization; frontend checks do not replace backend authorization.
- Paginated list endpoints reuse `src/common/pagination.ts`. Accept one-based `page` and `pageSize` with defaults of 1 and 10 and a maximum page size of 50. Return `{ items, pagination: { page, pageSize, totalItems, totalPages } }`. Apply endpoint-specific search, filters, and allowlisted sort in the data store before paging. Count with the same filters and use a unique tie-breaker for stable sorting. A page past the end returns empty items and the actual filtered totals.
- Read the count and the page rows in one `RepeatableRead` transaction so both share a snapshot; the default `ReadCommitted` can change `totalItems` between the two queries.
- Use appropriate HTTP statuses and stable error codes. Production errors must not expose stack traces, SQL, or connection details. Logs must not contain passwords, connection URLs, cookies, or tokens.
- The backend confirms monetary amounts, price snapshots, states, and permissions. Preserve numeric and time representations from the schema and contract; avoid precision loss or unilateral timezone changes.
- For payments/refunds, webhooks, room bookings, and concurrent changes, design transactions, idempotency, and database constraints. A separate check followed by a write does not establish concurrency safety.
- Bound every snapshot or optimistic retry. On exhaustion, throw an `ApiError` with a stable code (for example `409 TABLE_AREA_CHANGED`) and document it in the matching `src/config/*-openapi.ts`; an internal retry sentinel must not escape as a 500.
- Configure allowed CORS origins. Add endpoint-specific limits or rate limiting when the implemented functionality requires them.

## Shared database and environment

- MySQL is a shared MySQL HeatWave instance. Docker or a local database is not a scaffold requirement. The laptop reaches it through a self-managed OpenVPN server, not a Tailscale subnet router, because multiple subnet routers would conflict with the school VPN.
- On a database connection failure, ask the user about OpenVPN before investigating workarounds or changing configuration. Common cause: OpenVPN is not connected. Rare causes: Oracle maintenance, or the OpenVPN server failed after restarting `a1`. Confirm `openvpn-server@cafeinn` is the active unit; systemd may start the default OpenVPN unit instead even though the CafeInn unit is enabled.
- Provide placeholder values in `.env.example`; `DATABASE_URL` is the only runtime and Prisma connection setting. The `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, and `DB_PASSWORD` entries in `.env.example` are inert reference components for composing that URL; do not read them at runtime.
- Keep real `.env` files out of Git. URL-encode credentials when necessary; configure TLS according to the provider and retain certificate verification.
- Access or modify the shared database only when authorized by the task. Do not use introspection, `db push`, migration, reset, or seeding to verify the scaffold.
- Do not invent business models merely to generate a client. Use compatible stable CLI/client/adapter versions and verify generation without database access against the actual version.
- Review real migrations and coordinate who applies them to the shared database. Preserve migration history; do not independently alter the shared schema to make checks pass.
- Build, typecheck, and liveness must work without a real database. Database/concurrency verification requires an authorized environment; report when it is unavailable.
- Commit only the MySQL `FOR UPDATE OF <alias>` form in `src/modules/auth/auth.repository.ts`. MariaDB 13.x rejects it, so patch to `FOR UPDATE` in the working tree for a local DB suite and revert before staging (for local tooling with mariadb)

## Working and verification

- Write all repository documentation in English, including `AGENTS.md`, README files, architecture/setup/API guides, and documentation examples. Conversation follows the user's language.
- Before adding code, check existing implementations, the standard library, native platform features, and installed dependencies. Add a dependency only for a concrete need.
- Read actual versions and scripts from `package.json` and the lockfile; retain npm and compatible stable releases. If the scaffold or script is missing, report the limitation rather than inventing commands or results.
- Test affected behavior through its contract. Separate app composition from listening and database dependencies so HTTP can be tested independently when appropriate.
- SonarCloud analyzes every PR and does not run locally; the gate fails when new-code duplication exceeds 3%. Keep shared HTTP contract assertions in `tests/support/http-contract.ts` (session, foreign-origin, invalid-query, and OpenAPI helpers) and extend them instead of copying assertions between route test files.
- Sort with an explicit comparator: `.sort((left, right) => left.localeCompare(right))` for strings. A bare `.sort()` orders by UTF-16 code units, and Sonar flags it as S2871.
- Avoid nested ternary expressions (Sonar S3358); use a `Record<...>` lookup map or an independent `if`/`switch` statement.
- Use optional chaining for null-or-property checks (Sonar S6582), for example `if (row?.deletedAt !== null)` or `if (booking?.status !== 'HELD')`, instead of `if (!row || row.deletedAt !== null)`.
- Re-export imported constants directly with `export { SOURCE as ALIAS } from '...'` instead of importing and assigning them to new `export const` bindings.
- SonarCloud flags `await` inside loops; when sequential execution inside a single transaction is required for correctness (for example, later iterations reading earlier writes), keep `for...of` with a brief `// NOSONAR` justification rather than using `Promise.all` or async recursion.
- In gated concurrency tests, signal when the worker reaches the real lock query, not after a fixed sleep. Race each wait against worker completion and a timeout, keep the wait inside the `try` whose `finally` releases the gate, and settle every started worker in `finally`.
- Prove a regression test discriminates: bypass the fix, watch the test fail, then restore. A green test is not evidence until it has been red for the defect.
- Mocks do not prove actual database constraints or concurrency behavior. Report checks performed, results, and anything not verified.
- Keep changes within scope, preserve other contributors' work, and flag conflicts before editing the same area.

