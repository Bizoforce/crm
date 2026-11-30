# Build plan

## Decisions

| Topic | Decision |
| --- | --- |
| Location | Separate project, `D:\crm-node` |
| Scope | Every group in `screens.md`, delivered in phases |
| Data | Start empty, no import |
| Use | Internal, one company |
| Reference | Functions and user flows only; all code, UI text and assets are our own |

## Stack

Node.js, Fastify 5, Zod 4, PostgreSQL 16 through the `pg` driver with plain SQL
migrations, Next.js 16 with React 19, TypeScript, Tailwind 4.

No Prisma and no Redis: PostgreSQL is the only service. When background jobs are needed,
use a PostgreSQL-based queue (for example pg-boss).

The CRM is independent of the voiceagent, with its own folder, database container and
ports: web 4100, API 4101, PostgreSQL 5440.

## Layout

```
server/   Fastify API, one file or folder per feature under src/modules; SQL in migrations/
web/      Next.js staff area, customer portal, public pages
docs/     screen inventory and this plan
```

## Rules for every phase

- Permissions are checked in the API, not only hidden in the UI.
- Money uses decimal types, never floating point. Tax and rounding rules get tests.
- Document numbers are allocated inside a database transaction.
- Public document links use long random tokens.
- Secrets live in `.env`, which is never committed.
- A phase is done when its screens work in the browser and its tests pass.

## Phases

| # | Phase | Contents |
| --- | --- | --- |
| 0 | Foundation | Project setup, login, 2FA, staff, roles and permissions, settings store, layout, file uploads, activity log |
| 1 | Customers and leads | Customers, contacts, groups, leads, kanban, conversion, custom fields, tags, notes, filters |
| 2 | Work | Tasks, timers, checklists, projects, milestones, Gantt, discussions, calendar, to-dos, reminders |
| 3 | Sales and billing | Items, taxes, currencies, proposals, estimates, invoices, payments, credit notes, PDFs |
| 4 | Money in and out | Payment gateways (only those you use), subscriptions, expenses, contracts, e-signature |
| 5 | Support | Tickets, email-to-ticket, departments, knowledge base |
| 6 | Customer portal | Portal, public document links, web forms |
| 7 | Automation | Email templates and queue, scheduled jobs, notifications, SMS |
| 8 | Reports and extras | Reports, dashboard widgets, announcements, newsfeed, surveys, goals, exports, backup, AI |

Email sending and background jobs are set up as soon as a phase first needs them; phase 7
completes the templates and schedules.

Size: roughly 9 to 15 person-months of work for full parity. This is a judgment from the
size of the reference app, not a detailed estimate.

## To confirm

- Which payment gateways, SMS provider and email service will actually be used?
- Which currencies, tax rules and languages are needed?

## Progress

- Phase 0: done.
- Phase 1: done, except saved filters, file attachments on records, customer vault,
  bulk actions and consent tracking. Statements arrive with billing (phase 3), web forms
  and portal sign-in with phase 6, email lead import with phase 5.
- Phase 2: done, except recurring tasks (arrive with scheduled jobs), checklist templates,
  project files, project copy, a per-project activity feed and editing a project's Gantt
  by dragging.
- Phase 3: done, except server-made PDFs (screens print and save as PDF from the browser;
  files for email attachments come with email sending), emailing documents, recurring and
  scheduled invoices, billing expenses and tasks, batch payments, item groups and import,
  proposal templates, sales pipeline boards and exchange rates. Customer accept/decline,
  signatures and comments arrive with the portal (phase 6).
- Phase 4: expenses, subscriptions (raise draft invoices; no money collected), contracts,
  renewals and signing by private link are done. Not done: payment gateways (waiting to
  know which one), recurring expenses, expense import, contract templates, comments and
  attachments, and editing a subscription after it is created.
- Phase 5: tickets with departments, statuses, services, saved replies and attachments, and
  the knowledge base are done. Not done: email-to-ticket and emailing replies (need a mail
  service), spam filters and sender blocking (arrive with inbound email), helpful votes
  (with the portal), staff-is-replying notice, article ordering and AI suggestions.
- Phase 6: customer portal (invoices, estimates, proposals, contracts, projects, tickets,
  help articles, password change), private document links with accept/decline, and web
  forms for leads and tickets are done. Not done: self-registration and password reset by
  email, portal statement, calendar, files and company profile editing, GDPR screens,
  CAPTCHA on public forms, and estimate request forms.

- Phase 7: email templates and queue, in-app notifications, scheduled jobs (subscriptions,
  repeating tasks, overdue and expiry reminders, ticket auto-close) are done. Nothing is
  sent: no mail service is connected. Not done: the mail transport itself, password reset
  and invitations by email, email-to-ticket, SMS, scheduled sending of documents and
  recurring expenses. Jobs run inside the API every 15 minutes, so no queue library is used.

- Phase 8: 13 reports with CSV export, dashboard widgets, announcements, newsfeed, goals,
  surveys, and a backup script with a restore check are done. Not done: AI features (no
  provider chosen), charts, bulk PDF export, media library, e-invoicing, menu and theme
  options, modules and extra languages.

- SMTP sending (added after phase 8): set up and tested on the Email screen, password
  stored encrypted. This replaces the "nothing is sent" note under phase 7. A guided setup
  with "Sign in with Google / Microsoft" is also done, tested only against stand-ins for
  the providers. Not done: HTML messages and attachments.

### Before real customers use the portal

HTTPS hosting, `NODE_ENV=production`, backups, an independent security review, and make
sure the proxy passes the visitor's address so rate limits apply per visitor.

### Money rules

Line = quantity × rate rounded to 2 decimals. Discount comes off before tax, spread over
lines by amount. Each tax (name and rate) is calculated once on all lines it applies to,
then rounded. Halves round away from zero. Total = subtotal − discount + taxes + adjustment.
Numbers are never reused; deleting a draft leaves a gap.

