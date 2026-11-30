# CRM

Internal CRM. See `docs/plan.md` for phases and `docs/screens.md` for the target screens.

Node.js (Fastify 5) and Next.js 16, with PostgreSQL as the only service.

## First run

Create `.env` with `POSTGRES_PASSWORD`, and `server/.env` with `DATABASE_URL`,
`TEST_DATABASE_URL` (database name ending in `_test`), `PORT=4101`,
`WEB_ORIGIN=http://localhost:4100`, `UPLOAD_DIR=uploads`, `SEED_ADMIN_EMAIL` and
`SEED_ADMIN_PASSWORD`.

```
docker compose up -d --wait
docker compose exec postgres createdb -U crm crm_test
cd server && npm install && npm run seed
cd ../web && npm install
```

## Every day

```
docker compose up -d --wait
cd server && npm run dev     # API on 4101
cd web && npm run dev        # app on http://localhost:4100
```

Tests: `cd server && npm test`.

## Database changes

Add a new numbered file in `server/migrations/`. The server applies new files when it
starts (or run `npm run migrate`). Never edit a file that has already been applied.

## Backups

```
cd server && npm run backup              # database and uploads into backups/<time>/
cd server && npm run backup -- --check   # also restores into a new database and compares
```

Nothing runs this for you: schedule it, and copy `backups/` to another machine. The files
contain all company data and are not encrypted. `server/.env` is not included.

To restore, create an empty database, run `pg_restore` with `crm.dump` into it, point
`DATABASE_URL` at it and copy `uploads/` back into `server/`.

## Outgoing email

An administrator opens **Email** in the app, picks Gmail, Microsoft 365 or another server,
and follows the steps there: a password (an app password for Gmail), or "Sign in with
Google / Microsoft" after registering the CRM once with the provider. The redirect address
to register is shown on that screen and changes if the CRM moves to a new web address.
`server/.env` needs `APP_SECRET` (32+ random characters): it encrypts the saved mail
password and sign-in tokens. Keep it with your backups; without it the mailbox must be
connected again.

## Not done yet

- Password reset by email.
- Hosting: see `docs/hosting.md`. The production setup has not been deployed yet.
- Other gaps are listed phase by phase in `docs/plan.md`.
