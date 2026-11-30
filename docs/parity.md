# Original CRM compared with ours

Compiled from the original's controllers and settings screens and our code. It is a
feature-level comparison: screens were not compared field by field, so there are likely
smaller differences not listed.

## Built

Sign-in with two-factor and forgot password; staff, roles and per-person permissions;
dashboard with charts and reorderable widgets; global search; customers, contacts, leads
with web forms; proposals, estimates, invoices, credit notes, payments (one or several),
items, repeating invoices and expenses, scheduled sending, merging drafts, drawn
signatures; estimate requests; expenses; subscriptions; contracts; projects with billing;
tasks and time; tickets with merge, signatures, requester links, blocked senders and an
"also open" notice; knowledge base with optional public pages; calendar, to-dos,
reminders; newsfeed, announcements, goals, surveys; reports; customer portal with
statement, shared files, dates, company details, optional registration and staff preview;
email choices, consent record, data export, privacy and terms pages; online invoice
payment; PDF invoices and receipts; customer vault;
custom fields, saved filters, bulk actions, CSV import and export; company logo, accent
colour, hiding menu entries; browser notifications.

## Added 29 November 2026, from a second comparison

- **Sales and money:** emailed documents with PDF and view link; receipts; numbering and
  year formats; defaults per document type; amount in words, signature image and HSN/SAC;
  editing a payment; copying documents; contract PDF, email, merge fields and reminders;
  due-soon and expiry reminders; dated statements; list totals, filters and CSV export; sales
  person; per-document addresses and internal notes; more reports and expense options.
- **CRM, work, support, portal:** staff notifications; editable reminders and a fuller
  calendar; related records on client and lead pages; last-contacted and duplicate warnings on
  leads; more filters, sorting and exports; more ticket actions; dashboard widgets; portal
  colleagues, files and subscriptions; hand-over of a leaver's work; many smaller edits.

## Built, waiting for your keys

Only Razorpay has been tried against the real service: on 29 November 2026 a test-mode
netbanking payment of an invoice was made and recorded. Live mode, refunds, cards and UPI have
not been tried. On a computer whose antivirus inspects HTTPS, Node needs the operating
system's certificates (the development start command asks for them). None of the others has
been tried.

| Feature | Where to set it up | What you need |
| --- | --- | --- |
| Online invoice payment | Setup, Payment gateways | Razorpay, Stripe, PayPal, Cashfree or PayU keys |
| Sending email | Setup, Email | Your mailbox |
| Incoming email to tickets or leads | Setup, Integrations | A mailbox kept for this (IMAP) |
| Text messages | Setup, Integrations | Twilio, or MSG91 with a DLT-approved template |
| AI ticket summary and suggested reply | Setup, Integrations | An Anthropic API key |
| CAPTCHA on public forms | Setup, Integrations | Cloudflare Turnstile keys |
| Calendar in Google or Outlook | My profile | The CRM on a public web address |

## Decided

- Subscriptions email the invoice with a pay link; money is never taken automatically.
- Maps are a link that opens Google Maps.
- Notifications check every 15 seconds; there is no push server.
- English only.

## Still open

| Item | What is needed |
| --- | --- |
| E-invoicing (for example India GST IRN) | HSN codes, GSTINs and a GSP account; your accountant should confirm the rules |
| Automatic debit for subscriptions | A decision, and mandate testing with the gateway |
| Other languages | Which languages |

## Not built

| Item | Note |
| --- | --- |
| Custom lead and estimate-request form builder | Forms have fixed fields |
| Estimate request custom statuses | Fixed: new, in progress, quoted, closed |
| Several named taxes on one expense | Only the tax included in the amount is recorded |
| Changing a subscription's billing interval | Cancel it and create another |
| Formatted email templates and open tracking | Emails go with a simple layout; templates are plain text. Tracking opens was left out as a privacy choice |
| Custom fields on invoices and other sales records; tags beyond customers and leads | |
| Full theme and menu editor, media library | Accent colour and hiding menu entries only; shared files are under Files |
| Some original reports | |
| Installable modules, in-app updater | Removed on purpose |

## Still missing after the second comparison

| Item | Note |
| --- | --- |
| Client comments on proposals, optional lines on estimates | |
| Full project view in the customer portal | Customers see progress and milestones only, by choice |
| HSN/SAC column on the printed items table | Entered and stored, not printed as a column |
| Pay link and PDF on "Send reminder now" | A plain notice is sent |
| Week and day calendar views | Month only |
| Multi-choice survey questions | |

The comparison was made from the original's code, not by using both side by side, so smaller
differences may remain.

## Limits worth knowing

- PDF files use fonts covering Latin letters only: Hindi and other scripts, and the rupee sign, will not print.
- Online payment is tested only against stand-ins. Make a test-mode payment with each gateway before using it.
- Customers pay the whole balance; part payments are recorded by staff. Refunds are made in the gateway's dashboard
  and the payment removed or credited here by hand.
- No webhooks: a payment is confirmed when the payer returns, or by the 15 minute check for up to 7 days.
- Date pickers follow the browser's format; date-and-time inputs use the browser's time zone.
- CSV import and export of customers do not carry billing or shipping addresses.
- Portal contacts who forget a password need a new setup link.
- Forgot password, survey invitations and all other email need the mailbox connected.
- The customer vault needs `APP_SECRET`; losing that secret loses the stored passwords.

## Added in ours

Guided mailbox setup with a test before saving, encrypted mail credentials, hashed
private links, restore-checked backups, automated tests, production deployment files.

For a staffing business: employee attendance and leave, resources, vendors, deployments,
purchase orders, opportunities and a follow-ups list (see [staffing.md](staffing.md)).
