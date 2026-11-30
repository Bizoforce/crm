# Security review, 28 November 2026

Three reviewers read the code (access control; money; untrusted input and deployment).
Nothing was attacked on a running system, and this is not a penetration test.
Tests for the main problems are in `server/test/security.test.ts`.

## Fixed

- Staff portal preview could be made to act as the customer.
- Portal password links could be issued with more access than the giver had, or to take over
  a contact who already signs in; old links survived email and password changes.
- Signed contracts could be cancelled and then deleted.
- Money views and document conversion ignored some permissions.
- Online payments: a change of currency or customer could misdirect money; test payments
  settled real invoices on a live system; waiting requests could lock up the app; open orders
  could be forgotten; keys changed mid-payment stranded them.
- Merging drafts could allow double billing; resuming a subscription billed the paused months;
  billed time and expenses could be changed by a race or stranded by removing a line.
- A quote could be accepted after staff had changed it.
- A crafted signature image could freeze the server; certain emails could stop the mail reader
  or fill the disk.
- Private link keys were written to server logs.
- No per-account limit on wrong passwords; reset links could be disrupted.
- A saved mailbox password could be sent to a newly typed server.

## Known and accepted for now

| Risk | Note |
| --- | --- |
| No script restriction in the web security headers | Adding one needs a per-request nonce; no script injection was found |
| A customer who opens two gateways can pay twice | The second payment is flagged "Needs checking", to be refunded in the gateway |
| A forged sender who knows a ticket number can add a reply | Sender checks (SPF, DKIM) are not examined |
| Two-factor keys saved before this change are stored plain | Turn two-factor off and on again to encrypt them |
| No overall storage quota for uploads | Size is limited per file |
| Backups are unencrypted on the same machine | Copy them elsewhere, encrypted (see hosting notes) |
| Login lock can be used to lock someone out for 15 minutes | The price of stopping password guessing |

## Before going live

- Set `NODE_ENV=production`, a long `APP_SECRET`, HTTPS, and the real `WEB_ORIGIN`.
- Make one test-mode payment per gateway on a staging copy.
- Consider an outside security test if the system will hold sensitive customer data.

## Second review, 29 November 2026: staffing and salaries

Two reviewers read the new code (access and data exposure; input and logic). Reading only.
Tests are at the end of `server/test/staffing.test.ts`.

### Fixed

- Someone allowed to edit staff could reset a password and so read that person's salary slips
  and documents, or approve their own requests from the other account. **Now only an
  administrator** changes another person's password or email or reactivates them, and only an
  administrator gives, or manages roles with, Salaries or Employees edit.
- HR could cancel their own leave after taking it, or change their own joining date, leaving
  date or attendance tracking.
- A vendor-only user was sent client names and PO numbers; the activity log named employee
  and candidate files and showed attendance notes.
- Saving a record could silently swap an inactive client, vendor or closed PO for another.
- A crafted import file could freeze the server.
- Hand-made attendance entries could overlap; night shifts showed as absent; long attendance
  lists were cut short.
- A missed PO end date was never reminded; owners without PO access were told about orders.
- Smaller: odd input gave server errors, salary slip and PO races, loss-of-pay days beyond the
  month, search links with "+", negative numbers in CSV exports.

### Known and accepted for now

| Risk | Note |
| --- | --- |
| Anyone with resource or PO access sees all client names | Needed to choose a client |
| A reminder shows its lead, client or opportunity name to whoever it is given to | Also true of the older reminders |
| Leave allowances are shown, not enforced | The approver decides |
| An ended deployment with a later end date does not block a new one | Only active ones are compared |
| Deployments may quote a closed or expired PO | Not checked |
| Employee documents and salary data are in the unencrypted backups | Only PAN, UAN and bank details are encrypted |

## Third review, 29 November 2026: candidate selling and the features added from the original

Three reviewers read the new code (portal and CRM; sales, email and public routes; selling and
HR). Reading only, not a penetration test. Tests are in `server/test/review-three.test.ts`.

### Fixed

- **Billing:** merging, cancelling or deleting could lose the record of which deployment
  months were billed.
- **Private links:** moving a quote, invoice or contract to another client left earlier links
  working; copies (CC) carried the link that signs or accepts for the client; a contract
  signature did not cover its client or currency.
- **Portal:** a primary contact could restore access that staff had removed; password links
  survived a change of primary contact; attachments were matched by display name.
- **Rates and access:** rates could be wiped by someone unable to see them; two staffing
  reports showed more than the person's access; payments printed on PDFs for staff without
  payment access.
- **HR:** a correction could overlap someone still punched in, or move a very old entry.
- Smaller: stale interview reminders, status races on contracts, one failed repeat stopping
  the rest, reminder opt-out, upload limits, export column names.

### Behaviour that changed

- CC recipients get the PDF without the private link.
- After portal access is removed, only an administrator can give it back.
- A deployment with invoices cannot be deleted or moved to another person or client.
- A requirement with candidates cannot move to another client.
- Contract signing links opened before this change must be reloaded before signing.

### Known and accepted for now

| Risk | Note |
| --- | --- |
| Anyone who can see an invoice sees the rate billed on it | An invoice has to show it |
| `reports:view` shows company-wide sales lists | Give it only to people who may see them |
| A primary contact learns whether an email is already a contact | Rate limited |
| Staff notification emails and the mail queue show record titles | Visible to those who set up email |
| A task made from a ticket copies its first message | Readable by anyone who can see the task |
| Handing over a leaver's work moves records the new person may not be able to open | Administrator only |

## Fourth review, 29 November 2026: many companies on one installation

Two reviewers read the multi-company code (separation; sign-up, abuse and deployment). Reading
only. Neither found a way for one company to read or change another's records or files. Tests
are in `server/test/multitenant.test.ts`.

### Fixed

- A company's mail server could crash the whole system, or stall mail and scheduled work for all.
- Rate limits could be bypassed by changing how the address was written, which also allowed
  every account lock to be cleared.
- Sign-up could send many emails to one person; someone could set up an account for another
  person's email and keep its password (now chosen after the email is confirmed).
- Company limit counted unsafely; switched-off companies used up places; an unfinished company
  stayed stuck; a company whose database failed to update was still served.
- Database connections could run out; uploads, inbox attachments and receipt copies could pass
  the storage limit; switching a company off left people signed in.

### Open

| Risk | Note |
| --- | --- |
| Database size is not limited per company | Only files are |
| One server, one disk, backups on it | A full disk affects every company |
| Subdomain certificates are fetched one by one | Public authorities limit how many per week; a wildcard certificate avoids it |
| Company names can be guessed through the address check | |

### Added afterwards: a database user for each company

Each company now reaches its database as its own PostgreSQL user, which has no powers beyond
that database: it cannot open another company's database or the company list, create or drop
databases, or run programs on the server. The main account in `DATABASE_URL` is used only to
manage the list and to set these users up. Their passwords are derived from `APP_SECRET`.

Still true: the database server's own catalogue lets any user see the names of the other
databases and users, and so the companies' addresses.

### Added afterwards: CAPTCHA, terms and deletion

Sign-up needs a Cloudflare Turnstile check and acceptance of the operator's terms and privacy
notice. A company can be deleted from the command line once switched off. These three have
automated tests but no separate review.

## Super admin screen

One review after it was built found no way for a company to use or forge operator access. Fixed from
it: a stranger could lock an operator out by guessing; the proxy did not hide the certificate check
(`/api/platform/tls-check`) as intended; a switch-off that failed part-way was not recorded and left
old sign-ins; `adopt` would accept the platform database itself.

## Super admin controls added 30 November 2026 (not yet reviewed)

Owner recovery, sign-up approval, limits and on-screen mail and CAPTCHA settings. What guards
them: the super admin session and exact-origin check; a fresh authenticator code to turn off a
company administrator's two-factor or to change mail or CAPTCHA settings; password links sent
only to the administrator's own address; stored secrets encrypted and never returned. Have these
reviewed before going live: a super admin who also controls the platform's mail server could
receive an administrator's password link.
