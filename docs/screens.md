# Screen and flow inventory

Functional reference for the new CRM, written in our own words. It was taken from the
menus and controller action names of a locally running reference CRM. No code, templates,
text strings or assets are to be copied from it.

Screen-level fields and validation rules are not listed yet. Capture them at the start of
each phase by using the screens in the reference app.

## Staff area

| Group | Screens | Key actions and flows |
| --- | --- | --- |
| Sign-in | Login, two-factor, forgot/reset/set password | reCAPTCHA, logout |
| Dashboard | Widgets, payment and ticket charts | Reorder, hide and reset widgets |
| Staff | List, member, own profile, timesheets, notifications | Activate/deactivate, change password, 2FA, language |
| Roles | List, role editor | Per-feature permissions (view own, view all, create, edit, delete) |
| Customers | List, record, all contacts, groups, import | Duplicate name check, assign admins, vault, attachments, statement (PDF, email), log in as customer, bulk actions, GDPR consents |
| Leads | List, kanban, record, import, export, sources, statuses, web forms, email import | Status drag and drop, lost/junk, notes, activity, convert to customer, bulk actions |
| Proposals | List, pipeline, record, templates | Comments, send, expiry reminder, accept/decline, convert to estimate or invoice, copy, PDF |
| Estimates | List, pipeline, record | Numbering, send, expiry reminder, signature, convert to invoice, scheduled email, copy, PDF |
| Estimate requests | List, view, forms, statuses | Assign, tag, convert |
| Invoices | List, recurring, record | Numbering, record payment, apply credits, bill expenses and tasks, overdue reminders (pause/resume), cancel, mark sent, scheduled email, copy, PDF |
| Credit notes | List, record | Create from invoice, apply to invoices, refunds, void, PDF |
| Payments | List, record, batch payment | Send receipt, PDF |
| Items | List, groups, import | Search, copy, bulk actions |
| Expenses | List, record, categories, import | Receipts, recurring, convert to invoice, bulk actions, PDF |
| Subscriptions | List, create, edit | Send, cancel, resume, sync with gateway |
| Contracts | List, record, types | Template, content editor, signature, comments, renewals, attachments, send, PDF |
| Projects | List, record, Gantt | Members, milestones (kanban), files, discussions, notes, timesheets, expenses, activity, copy, invoice a project, view as customer |
| Tasks | List, kanban, detail, overview | Assignees, followers, checklists and templates, comments, reminders, timers, time log, priority, recurring, bulk actions |
| Support | Ticket list, new, thread | Departments, priorities, statuses, services, predefined replies, spam filters, block sender, staff-is-replying notice, AI summary and reply suggestion |
| Knowledge base | Articles, article, groups, kanban | Ordering, publish state, helpful votes |
| Utilities | Calendar, media library, bulk PDF export, activity log, mail pipe log | Events, reminders |
| Reports | Sales, invoices, items, payments, credit notes, proposals, estimates, customers, tax, expenses, expenses vs income, total income, leads, knowledge base | Date and currency filters, charts |
| Shared tools | Global search, notifications, to-do list, newsfeed, announcements, reminders, notes, saved filters, tags | Used across many screens |

## Setup

Staff, customer groups, support settings, lead settings, finance (taxes, currencies,
payment modes, expense categories), contract types, estimate request settings, modules,
email templates (enable/disable, test send, queue), custom fields, GDPR, roles, menu and
theme options.

Settings groups: general, company, localization, email, sales (general, invoices,
proposals, estimates, credit notes), subscriptions, payment gateways, customers, tasks,
tickets, leads, Google, Pusher, AI, calendar, PDF, e-signature, tags, SMS, cron, misc.

## Customer portal

Login, register, email verification, password reset, dashboard charts, announcements,
calendar, projects (with files and task comments), files, tickets, proposals, estimates,
invoices, statement, contracts, subscriptions, saved cards, company details, profile,
GDPR, language.

## Public pages (no login)

View and act on a proposal, estimate, invoice, contract or subscription by secure link;
web-to-lead form; estimate request form; public ticket form and ticket view; knowledge
base; consent page; privacy policy; terms; email open tracking.

## Background work

Recurring invoices, expenses and tasks; invoice, estimate, proposal, contract and task
reminders; scheduled emails; lead and ticket email import; ticket auto-close; log cleanup.

## Optional add-ons in the reference app

Database backup, e-invoice, CSV export, goals, Stripe iDEAL, menu setup, OpenAI,
surveys, theme style.
