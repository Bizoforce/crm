# Many companies on one installation

Off by default. With `MULTI_TENANT=yes`, companies sign up at your domain and each gets its own
CRM at its own subdomain.

## How it is separated

| Each company has its own | Shared by all |
| --- | --- |
| Database, with its staff, roles and records | One server, one API process |
| Database user, which can open only that database | One database server, and its main account for managing |
| Folder for uploaded files | The `APP_SECRET` that encrypts stored passwords and keys |
| Address (`name.yourdomain.com`) and sign-in cookie | |
| Mailbox, payment gateway keys, integrations, scheduled work | |

- Until a request's address names a company, no company database can be reached.
- Mail server names given by companies must be on the public internet, on a usual mail port.
- Each company has a file storage limit (`TENANT_STORAGE_MB`) and there is a limit on the
  number of companies (`MAX_TENANTS`).

## Signing up

1. Someone enters company name, address, their name and email at your domain, accepts your
   terms and privacy notice, and solves the "I am human" check.
2. A confirmation link goes to that email (valid 24 hours).
3. On that page they choose a password; this creates the database and the first administrator.

## Your terms and privacy notice

Sign-up stays closed until you publish both. Write them as plain text (have a lawyer do this:
none are supplied), then:

```
docker compose -f deploy/compose.yml --env-file deploy/.env exec -T api npm run tenants:prod -- legal set terms < terms.txt
docker compose -f deploy/compose.yml --env-file deploy/.env exec -T api npm run tenants:prod -- legal set privacy < privacy.txt
```

They are shown at `/signup/terms`. Each company's record keeps which version it accepted and
when, and every version in force is kept. Changing a text does not ask existing companies to
accept again.

## "I am human" check

Sign-up uses Cloudflare Turnstile. Create a widget for your domain at Cloudflare and set
`PLATFORM_CAPTCHA_SITE_KEY` and `PLATFORM_CAPTCHA_SECRET`. The server will not start in
production without them, unless you set `PLATFORM_CAPTCHA=off`.

## Super admin screen

At your domain's `/platform` (never at a company's address) you can see every company, its owner,
sign-up date, head count, last sign-in and size, switch it off or on, delete one that is switched
off, edit your terms and privacy notice, and read what was done there. It shows no company's
records.

There is no account until you make one on the server:

```
docker compose -f deploy/compose.yml --env-file deploy/.env exec api npm run tenants:prod -- admin add you@yourdomain.com
```

This prints a link, valid for 24 hours, on which you choose a password (12 characters or more)
and add an authenticator app. Anyone who has the link can take the account, so do not send it on.
`admin add` again starts an account over (lost phone or password); `admin remove` and
`admin list` do what they say. Sign-in needs email, password and code, and lasts an hour.
Deleting a company also asks for its address name and a new code.

## Managing companies from the command line

```
docker compose -f deploy/compose.yml --env-file deploy/.env exec api npm run tenants:prod -- list
docker compose -f deploy/compose.yml --env-file deploy/.env exec api npm run tenants:prod -- suspend acme
docker compose -f deploy/compose.yml --env-file deploy/.env exec api npm run tenants:prod -- activate acme
```

### Deleting a company

```
... exec api npm run tenants:prod -- suspend acme
... exec api npm run tenants:prod -- delete acme --confirm acme
```

This removes its database, database user, files and entry, and **cannot be undone**. Only a
switched-off (or never finished) company can be deleted. Backups already made still contain it
until they expire (`KEEP_DAYS`), and copies you made elsewhere keep it too. Take what the
company is owed (an export, for example) before deleting; there is no export command.

## Setting it up on a server

1. DNS: point both `yourdomain.com` and `*.yourdomain.com` at the server.
2. In `deploy/.env` set `MULTI_TENANT=yes`, `CADDYFILE=Caddyfile.multi`, `CRM_DOMAIN` and the
   platform mailbox (`PLATFORM_SMTP_URL`, `PLATFORM_MAIL_FROM`).
3. Start as in [hosting.md](hosting.md). No seed administrator is needed.

### Keeping an existing single company's data

Back up first. Create an empty database for the platform's list (`createdb -U crm crm_platform`),
set `CRM_DATABASE=crm_platform` and the settings above, start, then:

```
docker compose ... exec api npm run tenants:prod -- adopt yourname crm "Your Company"
```

Its files stay where they are. Staff then sign in at `yourname.yourdomain.com`, and links sent
earlier to the old address no longer open.

## What has been tested

Latest production run, after the super admin screen and candidate resumes were added: sign-up with
terms and the "I am human" check (Cloudflare's always-pass test keys), two companies kept apart
including uploaded resumes, the super admin screen's sign-in, figures, switching off and on and
deletion, the proxy hiding the certificate check, a backup of every database with one restored,
and a restart. Adopting existing data, deletion from the command line and a failing "I am human"
answer were not run again, and the screens were fetched but not clicked through.

Production images, run again after the review fixes and with a database user for each company.
Adopting data, the checks below and restoring one company all passed.

First production run:

29 November 2026, production images on a Windows laptop with Docker: running as one company;
switching to many and adopting that data; sign-up through the confirmation email (to a stand-in
mail server); two companies unable to read each other's records, files or sessions; mail
servers inside the network refused; HTTPS and the redirect from `http://`; backups of every
database and a restore of one company; restart; suspending a company.

**Not tested:** a real domain, wildcard DNS or public certificates. The test used the proxy's
own certificate, because no public authority signs `.localhost` names, so fetching a real
certificate on a company's first visit has never run. Try that on the server before inviting
anyone.

## Trying it on your own computer

Set `MULTI_TENANT=yes`, `WEB_ORIGIN=http://localhost:4100` and a `DATABASE_URL` naming an empty
database in `server/.env`. Sign up at `http://localhost:4100/signup`; without a platform mailbox
the confirmation link is printed in the API's log. Companies are at `http://name.localhost:4100`.

## Restoring one company

Stop the API. Create an empty database with the company's database name (see the `tenants`
table), restore its `.dump` into it with the main account as in [hosting.md](hosting.md), and unpack its
folder under `tenants/` from the uploads archive into the uploads volume. The list of companies
is in the platform database, which has its own dump.
Start the API: it makes the company's database user the owner again.

`APP_SECRET` also makes the companies' database passwords. If you change it, they are reset at
the next start (stored mail passwords and keys, however, can no longer be read).

## What is not there yet

- Plans, billing and usage limits other than storage and company count.
- Letting a company export or delete itself.
- Asking existing companies to accept changed terms.
- One database server for all. Many companies need more memory and connections; this has been
  tried with two.
- Emailed attachments received by the inbox reader are not counted against the storage limit
  before they are saved.

## Responsibilities

Running this for other companies means holding their employees', candidates' and clients'
personal data. Have a data processing agreement, a privacy notice and a breach plan, and get an
independent security test before opening public sign-up.
