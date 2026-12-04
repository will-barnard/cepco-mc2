# Mission Control (mc2)

The Chicago Electric Piano Company's shop app: tickets and the work queue,
estimates, inventory, parts and supplies, customers, and staff tools. Shopify
orders and Xero contacts sync in automatically.

Live at **https://mc2.chicagoelectricpiano.com**.

## Stack

- **Frontend:** Vue 3 + Vite, served by nginx
- **Backend:** Node + Express
- **Database:** PostgreSQL 16
- **Hosting:** Beachhead (Docker)

```
frontend/              Vue app and nginx config
backend/               Express API, scripts, tests
database/migrations/   numbered .sql files, applied on boot
assets/                the original Google Sheets exports, used by the importers
```

## Run it locally

```bash
cp .env.example .env    # set DB_PASSWORD and JWT_SECRET at minimum
docker compose up --build
```

On boot the backend applies any new migrations, seeds the default settings, and
creates the first admin from `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD` if
there are no staff accounts yet.

Without Docker, against a local Postgres:

```bash
cd backend  && npm install && npm run dev   # API on :3001
cd frontend && npm install && npm run dev   # app on :5173, proxies /api to :3001
```

## Configuration

Most things are set in the app under **Settings**: ticket categories, statuses,
priorities and flags, staff accounts, vendors, the labor rate, Shopify order
rules, and the Xero sync schedule.

Secrets and integrations (Shopify, Xero, Resend email, file storage) are
environment variables. They're listed with notes in `.env.example`.

## Changing the database

Add the next numbered file to `database/migrations/` (e.g.
`104_something.sql`). Each file runs once, in order, the next time the backend
starts.

## Tests

```bash
cd backend  && npm test   # API tests, against a running backend
cd frontend && npm test   # unit tests, no backend needed
```

## Deploying

Push to the deploy branch and Beachhead builds and swaps it in.

Set the environment variables as **global** variables in the Beachhead
dashboard, because `docker-compose.yml` reads them with `${VAR}` substitution.
Postgres is a stateful service and both volumes have fixed names, so redeploys
keep the database and uploaded photos.

## One-off scripts

Run from `backend/`:

- `npm run import:csv` imports the old job sheets.
- `npm run import:inventory` imports the old inventory log.
- `npm run shopify:register-webhooks` registers Shopify webhooks at shop
  level. Prefer declaring them in the Shopify app's config instead.

The importers take `--dry-run` (`npm run import:csv -- --dry-run`).
