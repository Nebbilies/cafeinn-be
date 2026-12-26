# CafeInn Backend

Express and strict TypeScript foundation for a single acoustic cafe: F&B/POS, events, and study rooms.

## Staff authentication and Mailpit

Set `DATABASE_URL`. If the portal runs outside `http://localhost:3000`, set `CORS_ORIGIN` to its exact origin for staff sign-in. On an existing database, check for usernames containing `@` with `SELECT id FROM employees WHERE username LIKE '%@%'` and resolve any matches before running `npx prisma migrate deploy`.

Start Mailpit for dev or demo and open its inbox at `http://127.0.0.1:8025`. SMTP hosts outside loopback must support STARTTLS.

```sh
docker run --rm -p 127.0.0.1:1025:1025 -p 127.0.0.1:8025:8025 axllent/mailpit
```

Set `RECOVERY_SECRET` in the backend `.env` to a per-environment key for password recovery codes. Changing it invalidates outstanding codes.

Artist invitation emails use `PUBLIC_APP_ORIGIN` and `EVENT_INVITATION_SECRET`. Set the origin to the public backend origin (HTTPS in production) and use a unique random secret of at least 32 characters, such as the output of `openssl rand -hex 32`. The backend uses this key to derive each response token from its stored random seed, invitation ID and choice, so an email retry can regenerate the same links. Keep the key stable while invitations are outstanding. Rotating it invalidates existing links. `RECOVERY_SECRET` serves password recovery independently.

The accept and decline links open a read-only confirmation page. The artist submits the displayed choice to record it. Both links then show the first recorded decision.

The invitation's `SENT` status records SMTP acceptance. Inbox delivery may be delayed, filtered, or fail after acceptance. Check the recipient address, spam folder and mail provider's delivery or bounce logs if the artist reports a missing email. The resend endpoint retries confirmed failures for the existing invitation. For `UNKNOWN`, staff can check the relay and explicitly resend with `{"confirmUncertainAttempt": <delivery.attempts>}`. An attempt with an expired claim and no recorded outcome is also `UNKNOWN`. Resending may deliver a duplicate, so the confirmation applies only to the current attempt number. Creation still returns the saved invitation and a `deliveryWarning` if email processing fails after commit. The delivery journal in `audit_logs` retains the recipient and original message context without response URLs or bearer tokens. [SMTP delivery and failure reports](https://datatracker.ietf.org/doc/html/rfc5321#section-6.1)

```sh
node -p "require('node:crypto').randomBytes(32).toString('hex')"
```

Set `TRUSTED_PROXY_IP` only if the gateway overwrites inbound `X-Forwarded-For`.

## Requirements

- Node.js **26.13.0 LTS** (supported range: `^26.13.0`).
- npm **11.20.0** or a compatible newer npm 11 release.
- Applying the database schema requires **MySQL 8.0.17+** with enforced CHECKs and JSON schema validation. The actual team server version must be verified before application.

Check `node --version` and `npm --version` in the terminal that will run the project. `.node-version` documents the target; a version manager such as Volta may still select a different installed runtime.

## Install and run

```sh
npm ci
npm run db:generate
npm run dev
```

The API listens on port 4000 by default. Database credentials are not required for startup or liveness. No `.env` file is created automatically. If configuration is needed, copy `.env.example` to `.env` and replace its placeholder values; real environment files are ignored by Git.

Production:

```sh
npm run build
npm start
```

Development executes erasable TypeScript natively through Node. Production executes compiled ESM JavaScript from `dist/`. Use `import type` and explicit relative `.ts` imports in source; the compiler rewrites extensions for production.

## Commands

| Command | Purpose |
| --- | --- |
| `npm run dev` | Start the API with native watch mode. |
| `npm start` | Run the compiled server. |
| `npm run build` | Generate Prisma Client, then compile the application. |
| `npm run typecheck` | Check application, tests, and Prisma configuration without emitting code. |
| `npm run lint` | Run ESLint. |
| `npm test` | Run real loopback HTTP tests through Node's test runner. |
| `npm run test:menu:db` | Verify menu writes, permissions, audit, and order price snapshots on isolated MySQL. |
| `npm run test:rooms:db` | Verify study-room directory, pricing seam, maintenance workflow, and audit rows on isolated MySQL. |
| `npm run test:bookings:db` | Verify staff-assisted study-room booking, conflict rules, and lock contention on isolated MySQL. |
| `npm run test:bookings-online:db` | Verify public study-room booking with email verification, code consumption, conflict rules, and lock contention on isolated MySQL. |
| `npm run test:event-bookings:db` | Verify event reservations, guest management, and lock contention on isolated MySQL. |
| `npm run test:shifts:db` | Verify cashier shift open, drawer movements, close reconciliation, handover, history, and lock contention on isolated MySQL. |
| `npm run db:validate` | Validate the local Prisma schema. |
| `npm run db:generate` | Generate the local client without connecting to the database. |

Generate the Prisma Client before type checking a fresh checkout. Generated code, build outputs, and dependencies are not tracked.

For `test:menu:db`, apply migrations to a fresh loopback MySQL schema named `cafeinn_menu_test_*`, then point `MENU_TEST_DATABASE_URL` to that schema. The test writes its own staff and order fixtures. Each run uses a fresh schema.

For `test:rooms:db`, apply migrations to a fresh, unseeded loopback MySQL schema named `cafeinn_rooms_test_*`, set `ROOMS_TEST_DATABASE_URL` to that schema, and run `npm run test:rooms:db`. Each run uses a fresh schema.

Room-booking creation uses one InnoDB lock row shared by assisted and online requests. Apply the room-booking lock migration before deploying the API. The migration inserts the internal row; demo seeding is independent. A busy creation lock is retried and then returns `409 BOOKING_CONFLICT`.

For `test:bookings:db`, apply migrations to a fresh, unseeded loopback MySQL schema named `cafeinn_rooms_test_*` and run `npm run test:bookings:db` against it through the shared `ROOMS_TEST_DATABASE_URL` guard. The suite writes its own permission, employee, and study-room fixtures and rejects a nonempty schema, so use a schema that `test:rooms:db` has not used.

For `test:bookings-online:db`, use the same `ROOMS_TEST_DATABASE_URL` guard and another fresh, unseeded `cafeinn_rooms_test_*` schema, then run `npm run test:bookings-online:db`. The suite seeds its own study rooms and booking policy, sets `ROOM_BOOKING_SECRET` itself, and rejects a nonempty schema. Online room booking needs `ROOM_BOOKING_SECRET` (at least 32 characters) in the running environment; without it the public challenge endpoint answers 503 `ROOM_BOOKING_VERIFICATION_UNAVAILABLE`.

For `test:event-bookings:db`, run the Prisma generation step above, then apply the existing migrations to a fresh, unseeded loopback MySQL schema named `cafeinn_bl052_*`. Set `EVENT_BOOKING_TEST_DATABASE_URL` to that schema and run `npm run test:event-bookings:db`. The connection needs read access to MySQL's `performance_schema.data_locks` and `performance_schema.data_lock_waits`. The suite leaves its fixtures behind and rejects nonempty schemas, so use a fresh schema for every run.

For `test:shifts:db`, run the Prisma generation step above, apply migrations to a fresh, unseeded loopback MySQL schema named `cafeinn_shifts_test_*`, export `SHIFTS_TEST_DATABASE_URL` pointing to that schema, and run `npm run test:shifts:db`. The rollback test requires permission to create and drop a trigger on `audit_logs`. Use a fresh schema for every run.

Existing shift databases can apply the additive drawer request-ID migration with Prisma Migrate. New drawer movements use a UUID request ID and require a reason. The opening and closing previews supply the revision consumed by the corresponding writes. See the Shifts section of the OpenAPI document for request and conflict shapes.

## Environment

| Variable | Default or requirement |
| --- | --- |
| `NODE_ENV` | `development`; also accepts `test` or `production`. |
| `PORT` | `4000`. |
| `CORS_ORIGIN` | Defaults to `http://localhost:3000`. Use one HTTP(S) origin, or `*` for cookie-free cross-origin access with staff cookies limited to the default portal origin. |
| `LOG_LEVEL` | `info`; supports Pino levels and `silent`. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_FROM`, `SMTP_USER`, `SMTP_PASS` | Shared mail transport. Defaults target local Mailpit at `127.0.0.1:1025` with sender `cafeinn@example.com`. `SMTP_USER` and `SMTP_PASS` are optional for SMTP AUTH and must either both be set or both be omitted. |
| `PUBLIC_APP_ORIGIN` | Required for artist invitations. Use the backend origin and HTTPS in production. |
| `EVENT_INVITATION_SECRET` | Required for artist invitations. Set a unique random key containing at least 32 characters. |
| `RECOVERY_SECRET` | Required for staff password recovery. Use a separate key. |
| `ROOM_AVAILABILITY_PUBLIC_RATE_LIMIT_PER_MINUTE` | Optional positive integer, default `60`. Anonymous study-room availability requests per caller address per minute. Must stay lower than the staff budget. |
| `ROOM_AVAILABILITY_STAFF_RATE_LIMIT_PER_MINUTE` | Optional positive integer, default `720`. Staff study-room availability requests per caller address per minute, on a limiter independent from the anonymous budget. The shared address bucket is sized as a flood gate for three counter machines at 240 requests each; the first rejection in a window logs a warning. |
| `ROOM_BOOKING_HORIZON_DAYS` | Optional integer from `1` to `365`, default `7`. Availability publishes the booking window as today through `ROOM_BOOKING_HORIZON_DAYS - 1` days ahead in `Asia/Ho_Chi_Minh`. |
| `DATABASE_URL` | Optional for startup/liveness; required when database access is explicitly requested. |

`DATABASE_URL` is the single source for connection configuration:

```text
mysql://USER:PASSWORD@HOST:3306/DATABASE
```

Set the complete URL in `.env`. The native environment loader does not interpolate variables.

Percent-encode special characters in credentials. Configure TLS and any private CA according to the shared database provider; retain certificate verification. CLI and runtime adapter TLS options must both be checked against the selected provider and driver. Do not copy legacy connector parameters without confirming adapter support.

The CLI has a non-routable placeholder for local validation/generation only. Runtime access rejects a missing/invalid URL and creates Prisma lazily. The HTTP app never initializes Prisma for liveness. No database connection, schema introspection, migration, reset, seed, or provisioning is part of this scaffold.

The physical schema contains 39 business models and retains the ERD's 48 foreign keys. Its English names, JSON weekdays, timestamp conventions, metadata, and soft-delete scope follow the approved [database design](docs/database-design.md). See the [field catalog](docs/database-field-catalog.md) for every column, enum translation, and approved difference from the source ERD.

## Database conventions

- Money is integer VND. Preserve unsigned monetary values and signed opening cash adjustments. A missing report amount is different from confirmed zero.
- Instants use `TIMESTAMP(3)`. Runtime options enforce UTC for driver conversion and connection initialization; reporting/calendar rules use `Asia/Ho_Chi_Minh`. MySQL TIMESTAMP ends in January 2038. Local `DATE` and recurring `TIME` values are separate from instants.
- Connection options come from `DATABASE_URL`. Driver-native JSON options such as `ssl` must be URL-encoded, with certificate verification enabled. UTC overrides URL timezone settings. Runtime driver options and Prisma CLI TLS parameters differ; the database owner must verify both against the actual provider. No provider TLS handshake has been verified by local option tests.
- Every table has creation metadata; 32 mutable tables have Prisma-managed update metadata. Raw SQL writers must explicitly maintain `updated_at` themselves.
- Soft deletion is limited to employees, artists, menu categories/items, service areas, tables, and rooms. Their unique values remain reserved after deletion. Restore the existing record to reuse them. Normal selection/authentication must exclude deleted records; historical reads must retain their references. These are contracts for future services, not implemented delete/restore APIs.
- `v_payment_allocation_orders` resolves direct item-money, surcharge, and room-rental allocations to their original order. Consumers must filter transaction kind/status and must not double-count full order totals with separate source components. Collection/refund reporting uses actual confirmation/completion events, not the creation time of a pending payment request.

## HTTP contract

`GET /api/v1/health` returns HTTP 200:

```json
{ "status": "ok", "service": "cafeinn-be" }
```

This confirms API liveness, not database readiness.

Unknown routes return HTTP 404:

```json
{ "error": { "code": "NOT_FOUND", "message": "Resource not found." } }
```

Unexpected errors return HTTP 500 with a generic `INTERNAL_ERROR` message. Internal exception details are not returned. CORS permits the configured frontend origin; it does not authenticate callers.

## Structure and verification limits

- `src/app.ts`: app composition without listening or database access.
- `src/server.ts`: startup, safe lifecycle logging, and shutdown.
- `src/modules/`: business capabilities; the initial health route is intentionally small.
- `src/common/`: error handling and shared infrastructure.
- `src/config/`: environment loading and validation.
- `src/database/`: lazy Prisma access; generated client lives in ignored `src/generated/prisma/`.
- `tests/`: public HTTP behavior, including a separate error fixture.

Future business modules use routes, controllers, schemas, services, and business-specific repositories when each layer has actual work. See [AGENTS.md](AGENTS.md).

## Migration workflow

### Create a new migration

Set `DATABASE_URL` in `.env`, pointing to a development MySQL database with shadow-database support. Update `prisma/schema.prisma`, then run:

```sh
npm ci
npm run db:validate
npx prisma migrate dev --name describe_change --create-only
```

Replace `describe_change` with the change name. Review `prisma/migrations/<timestamp>_describe_change/migration.sql`; add any required CHECK, VIEW, or collation SQL before applying.

### Apply on development

```sh
npx prisma migrate dev
npm run db:generate
```

### Preflight existing profit report versions

Before deploying `202612050002_profit_report_versions` to an existing database, connect to the same target as `DATABASE_URL` and run this read-only query in a MySQL client:

```sql
SELECT from_date, to_date, version, COUNT(*) AS report_count
FROM profit_reports
GROUP BY from_date, to_date, version
HAVING COUNT(*) > 1;
```

Proceed to `migrate deploy` only if the query returns zero rows. If it returns any rows, stop before applying any migration. Have the migration owner resolve the conflicting versions while preserving report IDs, report lines and audit history, then rerun the check. Keep report writes paused from the check through deployment so a duplicate cannot appear in between. Skip this query for a fresh database where `profit_reports` has yet to be created.

### Apply reviewed migrations on the shared database

Set `DATABASE_URL` to the intended target and complete the [profit report version preflight](#preflight-existing-profit-report-versions) when the BL-065 report migration is pending. Then run:

```sh
npx prisma migrate deploy
npm run db:generate
```

Coordinate shared-database application with the migration owner. Do not edit migrations that have already been applied.

## Demo data

After applying migrations to an **empty development database**, set `DATABASE_URL` and choose a `DEMO_SEED_PASSWORD` in `.env`, then run `npm run db:seed`. This creates 150 orders, menu/rooms/events, payments/refunds, shifts, reports, and 10 employees. A completed seed rerun needs no password and makes no changes. A populated database without the seed marker is rejected.

Preview without a database connection: `npm run db:seed -- --dry-run`. Add `--reference-date 2026-11-12` for a reproducible Vietnam calendar date; otherwise the current Vietnam date is used. The original date stays unchanged on reruns.

The seed stores snapshots for its demo receipts. On an existing database with
earlier receipts, run `npm run db:backfill:receipt-snapshots` after applying the
receipt snapshot migration and before enabling receipt reads, reprints, and
delivery. The command fills missing snapshots from the current receipt data
and reports any receipt IDs that need reconciliation. It can be rerun after
reconciliation. Compare with issued documents when the original wording matters.

### Recover a failed original receipt delivery

Original delivery uses a claim ID. Apply pending migrations before starting the
updated backend. No seed or backfill is needed for the claim ID column.

After a dispatch error, the backend tries up to three times to release the
claim. If all attempts fail, it logs the receipt ID and claim ID. Once the
database is available, an operator can release that specific claim after
confirming through the mail or print system that the document was never
accepted. Substitute the logged values in this statement.

```sql
UPDATE receipts
SET original_delivery_state = 'NOT_DELIVERED',
    original_delivery_claim_id = NULL
WHERE id = <receipt_id>
  AND original_delivery_state = 'PENDING'
  AND original_delivery_claim_id = '<claim_id>';
```

Leave an unconfirmed outcome pending until the dispatch is reconciled.

### Upgrade legacy demo profit reports

Fresh seeds already include the revised BM28 examples. For a database seeded by the earlier version, point `DATABASE_URL` at your authorized demo database. Run the [profit report version preflight](#preflight-existing-profit-report-versions) before applying any pending BL-065 migrations. After the migrations, preview the replacement:

```sh
npm run db:seed:upgrade-profit -- --dry-run
```

The preview reads the target and prints the date, three report IDs and a status of `ready` or `unchanged`. If it returns `ready`, apply the replacement:

```sh
npm run db:seed:upgrade-profit -- --apply
```

The upgrade verifies the demo marker, original report rows and the supporting expense, check-in and room records before changing the three snapshots in one transaction. It preserves their IDs, periods and versions. Operational rows are untouched. The legacy fixture lacks reliable recognition evidence for A and D, so the upgraded examples remain provisional. The original audit history is retained. A repeat upgrade returns `unchanged`.

Apply the upgrade before serving reports from an older seeded database. For a new report, preview the inclusive Vietnam dates with `/api/v1/profit-reports/expense-summary` and `/api/v1/profit-reports/revenue-summary`. Submit `expenseConfirmations` and `revenueConfirmations` with each reconciled line's `code`, `digest` and `note` when creating a version. Confirm an empty line only after establishing coverage for that line and period. Missing source evidence leaves the report provisional. Checking compares the saved evidence with current data, and CSV export uses the selected saved version. See the [decision log](docs/decision_log.md#bl-065-period-expenses-and-profit-reporting) and `/api-docs/` for the contract.

### Confirm evidence on an existing current-format demo seed

For a demo database that already has the current BM28 fixtures, preview the revenue evidence backfill on the authorized demo target:

```sh
npm run db:seed:upgrade-profit -- --confirm-revenue --dry-run
```

The preview compares the fixture reports, refund records and current revenue digests. If the result is `ready`, apply it:

```sh
npm run db:seed:upgrade-profit -- --confirm-revenue --apply
```

The backfill adds classification to verified demo refund audit details and appends confirmed snapshots for complete demo reports. It preserves report versions, amounts and operational transactions. A repeat returns `unchanged`. The legacy demo upgrade above retains its provisional report status where A or D lacks source evidence.

New demo accounts use the password configured when the seed first ran:

| Username | Roles | Status |
| --- | --- | --- |
| `admin` | ADMIN | Active |
| `event01`, `event02` | EVENT_STAFF | Active |
| `sales01`, `sales02`, `sales03` | SALES_STAFF | Active |
| `event.sales` | EVENT_STAFF, SALES_STAFF | Active |
| `admin.sales` | ADMIN, SALES_STAFF | Active |
| `sales04` | SALES_STAFF | Inactive |
| `sales05` | SALES_STAFF | Soft-deleted |

## Program management

Staff program management now supports special drafts, recurring previews/selected generation and guarded draft edits/deletion. Review the new program migration before recurring operations. Preview/create use existing staff authentication with no separate signing secret. See [program management](docs/program-management.md) for contracts, locks, repeat-submission behavior, configuration and isolated MySQL tests. Existing demo/shared databases were not migrated by this implementation.

## Public program lookup

Guests can browse `GET /api/v1/public/programs` without signing in. Use `fromDate` and `toDate` for inclusive Vietnam start dates and `search` for the program name or a visible artist's stage name. Direct details at `GET /api/v1/public/programs/{programId}` remain available after the program ends. Special events include advisory seat counts and the registration state. Recurring programs are free. See `/api-docs/` for the response fields and closure reasons.

Details use the effective BL-049 publication, including published slot content. When a schedule is updating or cancelled, details show that state, omit the slots, and close registration.

Run the public lookup integration scenario with `node --test tests/public-programs.integration.ts` and `PROGRAM_TEST_DATABASE_URL` set to an empty, migrated, disposable MySQL schema on loopback with the `cafeinn_program_test_` prefix.
