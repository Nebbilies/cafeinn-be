# CafeInn Backend

CafeInn is the API for an acoustic café. It handles staff accounts and roles, menu and POS orders, payments and refunds, study-room bookings, live events, and operational reports.

Built with Node.js, Express, TypeScript, Prisma, MySQL, and Zod. [Frontend and portal setup](https://github.com/Nebbilies/cafeinn-fe)

## Run locally

Use Node.js `26.13.0` (`^26.13.0`), npm `11.20.0` or a compatible newer npm 11 release, and MySQL `8.0.17+` for database-backed workflows. MySQL 8.4 is an option for a local demo.

### 1. Install and configure

```sh
npm ci
cp .env.example .env
npm run db:generate
```

Create an empty MySQL database, or start one with Docker using these local-only example credentials.

```sh
docker run -d --name cafeinn-mysql -p 127.0.0.1:3306:3306 -e MYSQL_DATABASE=cafeinn -e MYSQL_USER=cafeinn_dev -e MYSQL_PASSWORD=local-dev-password -e MYSQL_ROOT_PASSWORD=local-root-password mysql:8.4
```

Set the complete connection URL in `.env` and set `CORS_ORIGIN` to the frontend origin. These values match the local Docker example.

```dotenv
PORT=4000
CORS_ORIGIN=http://localhost:3000
DATABASE_URL=mysql://cafeinn_dev:local-dev-password@127.0.0.1:3306/cafeinn
```

Percent-encode special characters in your database credentials. For a shared database, use the connection and TLS settings from the database owner.

### 2. Prepare the database and start the API

```sh
npx prisma migrate deploy
npm run dev
```

For a demo on an empty development database, set `DEMO_SEED_PASSWORD` in `.env` and run `npm run db:seed` after applying migrations. The seed adds sample orders, rooms, events, and staff accounts. Sign in to the frontend as `admin.sales` with the password you chose. The seed leaves an already seeded database unchanged and rejects an unrelated populated database. [Demo accounts and database procedures](docs/operations.md#demo-data)

### 3. Check the API

| Local URL | Purpose |
| --- | --- |
| [http://localhost:4000/api/v1/health](http://localhost:4000/api/v1/health) | Check API liveness. Database readiness requires a database-backed request. |
| [http://localhost:4000/api-docs/](http://localhost:4000/api-docs/) | Browse and try the API in Swagger UI. |
| [http://localhost:4000/api-docs.json](http://localhost:4000/api-docs.json) | Read or import the OpenAPI document. |

## Optional integrations

| Feature | Configuration in `.env` |
| --- | --- |
| Password recovery | `RECOVERY_SECRET` and SMTP. Rotating the key invalidates outstanding codes. |
| Booking verification and artist invitations | SMTP plus the relevant key in [.env.example](.env.example). Invitations use `PUBLIC_APP_ORIGIN` for response links. |
| VietQR and SePay | `VIETQR_BANK_BIN` and `VIETQR_ACCOUNT_NUMBER` for QR generation. Configure `PAYMENT_WEBHOOK_SECRET` to receive SePay confirmations. |
| Menu and event images | `CLOUDINARY_URL` enables image uploads. |

For local mail, use Mailpit. The example env points to its SMTP port `1025`. Open the [Mailpit inbox](http://127.0.0.1:8025) to view sent test messages.

```sh
docker run --rm -p 127.0.0.1:1025:1025 -p 127.0.0.1:8025:8025 axllent/mailpit
```

## Checks and production build

```sh
npm run lint
npm run typecheck
npm test
npm run build
npm start
```

`npm test` runs unit and loopback HTTP tests. The `test:*:db` scripts have separate MySQL requirements. For a shared database, coordinate migration deployment with the owner and review the relevant preflights before running Prisma Migrate. [Operations guide](docs/operations.md)

## Project layout

- `src/modules/` holds business routes, services, schemas, and data access.
- `src/common/` and `src/config/` hold shared infrastructure, environment configuration, and OpenAPI definitions.
- `prisma/` contains the schema, migrations, and demo seed. `tests/` contains unit, HTTP, and database checks.

See the [database design](docs/database-design.md), [field catalog](docs/database-field-catalog.md), and [repository guidelines](AGENTS.md).
