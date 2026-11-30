# Hosting the CRM

One Linux server running Docker. `deploy/compose.yml` starts PostgreSQL, the API, the web
app, a Caddy proxy that handles HTTPS, and a daily backup.

**Status:** on 28 November 2026 the images were built and the stack was run on a Windows
laptop with Docker, using `localhost` and Caddy's own certificate: sign-in, a record, an
invoice PDF, a file upload, a backup, the restore steps below and a restart all worked. It has
not run on a Linux server, with a real domain and public certificate, or under load, and the
`http://` to HTTPS redirect was not checked.

On 29 November 2026 it was rebuilt with the staffing and salary features ([staffing.md](staffing.md))
and tried the same way: imports, an employee's own access, salary slips, documents, reports,
backup with restore and a restart all worked.

On 29 November 2026 the images were built again with all later features and run in both
single-company and multi-company mode ([multi-tenant.md](multi-tenant.md)). In single-company
mode only sign-in, a client and a file upload were checked that time.

## What you need

- A server with Docker and the Compose plugin. About 2 vCPU and 4 GB of memory is a
  reasonable starting point (a guess, not measured).
- A domain name whose DNS record points at the server.
- Ports 80 and 443 open. Nothing else needs to be open except your own SSH access.

## First deployment

1. Copy the project to the server (git clone, once it is in a remote repository).
2. `cp deploy/.env.example deploy/.env` and fill it in. Then `chmod 600 deploy/.env`.
3. Start it:

   ```
   docker compose -f deploy/compose.yml --env-file deploy/.env up -d --build
   ```

4. Create the first administrator:

   ```
   docker compose -f deploy/compose.yml --env-file deploy/.env exec api npm run seed:prod
   ```

5. Remove `SEED_ADMIN_EMAIL` and `SEED_ADMIN_PASSWORD` from `deploy/.env`, run the `up`
   command again, then sign in and turn on two-factor under **My profile**.

The database starts empty. Nothing from the development computer is copied.

## After the first sign-in

- **Settings:** company details, time zone, number prefixes.
- **Finance setup:** taxes, currencies, payment methods.
- **Staff and Roles:** give each person only what they need.
- **Email:** connect the mailbox again. For "Sign in with Microsoft / Google", add the new
  redirect address shown on that screen to the app registration.

## Updating

```
docker compose -f deploy/compose.yml --env-file deploy/.env up -d --build
```

Database changes are applied when the API starts. Take a backup first: there is no
automatic way back from a database change.

## Backups

The `backup` service writes to `backups/` once a day (and on each start), keeping
`KEEP_DAYS` days. Look at `docker compose ... logs backup` for `FAILED`.

**They are on the same server, unencrypted.** Copy them elsewhere, encrypted. Keep
`APP_SECRET` separately.

### Restore (into an empty database)

```
docker compose -f deploy/compose.yml --env-file deploy/.env stop api
docker compose -f deploy/compose.yml --env-file deploy/.env exec postgres createdb -U crm crm_restored
docker compose -f deploy/compose.yml --env-file deploy/.env exec -T postgres pg_restore -U crm -d crm_restored < backups/crm-<time>.dump
```

Check the data, point `DATABASE_URL` in `compose.yml` at `crm_restored`, unpack
`crm-<time>-uploads.tar.gz` into the uploads volume, and start the API. Practise this once
before you need it.

## Checklist before real customers

- [ ] HTTPS works and `http://` redirects to it.
- [ ] A restore has been practised on the server.
- [ ] Backups are copied off the server.
- [ ] Administrators have two-factor on.
- [ ] Server updates and a firewall are taken care of.
- [ ] Someone is told when the site or a backup fails.
- [ ] Independent security review, especially the portal, public links and file uploads.
- [ ] Accountant has confirmed tax, rounding and numbering.
- [ ] Rate limits seen to count visitors separately.
- [ ] Privacy notice and data retention decided.

## Limits of this setup

- One server: if it fails, the CRM is down until restored.
- Run one API container only. Scheduled jobs tolerate two, but uploads and rate limits
  are per server.
