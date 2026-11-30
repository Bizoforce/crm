# Staffing, Phase 1

Added 28 November 2026. Salary slips were added on request. Payroll calculation, client
timesheets, invoicing automation and billing are not part of this phase.

## Two kinds of people

| | Employee | Resource |
| --- | --- | --- |
| Who | Your own staff | Candidates and people placed with clients |
| Added under | Setup, Staff | Staffing, Resources |
| Sign-in | Yes | No |
| Attendance and leave | Yes (can be switched off per person) | No |

If someone placed with a client is also your own employee and should mark attendance, give
them a staff account as well. The two records are not linked.

## Selling candidates to clients

The people placed with clients are what the company sells. The flow:

1. **Staffing, Requirements:** what a client asked for (role, people needed, skills,
   experience, location, job description). A new prospect starts as a lead.
2. On the requirement, **Shortlist** candidates. The list suggests free people whose skills
   match; the search finds anyone.
3. On the submission: set the rate charged and the rate paid, then **Send the profile** to the
   client's contacts, with chosen files such as a CV.
4. Move it through interview, selected, offered, joined or rejected. Setting an interview
   reminds its handler an hour before.
5. **Create the deployment** when the person joins; the rates carry over.
6. On the deployment, **Draft invoice** for a month: quantity times the client rate. Add tax
   and send it from Money, Invoices. A month is not billed twice.

- Rates and margin need the separate **Rates** permission; without it they are hidden.
- The profile email lists name, title, experience, skills and location. It never includes the
  person's phone or email, vendor or pay. **Attached files go unchanged:** check that a CV
  does not show contact details.
- It needs a connected mailbox. Without one, set the stage to "Sent to client" by hand.
- Invoices are made one deployment and month at a time; nothing is billed automatically.
- Reports: candidates put forward by client, and rates and margin of deployments.

## What there is

- **HR:** employee details and documents; punch in and out with hours; corrections by HR
  with a reason (the activity log keeps the old times); leave types, yearly allowances,
  requests, approval, balances; holidays and weekly days off.
- **Staffing:** vendors; resources with skills, availability, payroll type and files;
  deployments with a client, vendor and PO; purchase orders in both directions with files.
- **CRM:** clients, contacts and leads as before; client requirements; a follow-ups
  list.
- **Dashboard:** own punch button, employees present, leave to decide, active resources,
  new leads (7 days), pending follow-ups, POs ending within 30 days.
- **Reports:** attendance by employee and by day, leave, deployments, PO expiry.

## Setting up

1. Setup, General settings: press **Use the staffing layout**, then **Save menu**; check the
   weekly days off (default Saturday and Sunday) and PO reminder days (30, 15, 7).
2. HR, Leave requests: adjust leave types and add holidays. The four starting types and
   their allowances are placeholders, not advice.
3. Setup, Staff: add each employee. Give them the **Employee** role (no boxes ticked): they
   see their own attendance, leave, details and documents.
4. Setup, Roles: for other jobs, tick what they need.

| Permission | Opens |
| --- | --- |
| Employees: view | Everyone's details, documents, attendance and leave |
| Employees: edit | Change details, add documents, correct attendance, approve leave, set up leave types and holidays |
| Resources | Resources and deployments |
| Vendors | Vendors |
| Purchase orders | Purchase orders |
| Salaries | Everyone's pay and salary slips |
| Opportunities | Client requirements ("view own": the ones they own or added) |
| Resources and Opportunities | Submissions need both |
| Rates | What clients are charged and candidates are paid |

## Salary slips

HR, **Salaries**. Amounts are typed by you; nothing is worked out from tax, provident fund or
attendance.

1. **What each person is paid:** earnings, deductions, and optionally PAN, UAN and bank
   details (stored encrypted with `APP_SECRET`; the slip shows only the account's last four
   digits).
2. Choose a month and **Make draft slips**. Check each one; change lines or loss-of-pay days
   where needed. Days are printed but change no amount.
3. **Publish.** Each person then sees their own under HR, My attendance & leave, and
   downloads the PDF. **Withdraw** takes a slip back so it can be corrected.

- Permission **Salaries** (view, edit) is separate from Employees. Administrators always have
  it. Without it a person sees only their own published slips.
- Nobody but an administrator sets their own pay or changes their own slip.
- Whoever joined or left during a month gets the full amount in the draft; the screen names
  them so you can change it.
- The activity log records who did what, without amounts. **Reports** has a salary register.
- The PDF uses Latin letters only and writes the currency code (INR), not the rupee sign.
  Net pay is not written out in words.

## Importing from a spreadsheet

**Import** is on HR, Employees and on Staffing, Resources, each with an empty file to fill in.
In Excel, save as **CSV UTF-8**. Up to 1000 rows at a time. If any row is wrong, nothing is
imported and the message names the row.

**Employees** (`email` is required)

`email, first_name, last_name, employee_code, designation, department, joined_on,
date_of_birth, phone, address, emergency_contact, manager_email, track_attendance`

- A new email address becomes a sign-in with the Employee role; it needs both names, and you
  need the permission to create staff.
- New people have no password. Set one under Setup, Staff, or once email is connected they
  use **Forgot password**.
- For an email already listed, filled cells replace the details and empty cells change
  nothing. Names and roles are not changed.
- Dates: the format chosen under Settings, or `YYYY-MM-DD`. `track_attendance`: yes or no.

**Resources** (`name` is required)

`name, email, phone, title, skills, experience_years, location, source, availability,
payroll, vendor, notes`

- Skills separated by semicolons. `availability`: available, shortlisted, not available.
  `payroll`: vendor, company, other.
- A vendor not yet listed is added, and the result names it so that spelling can be checked.
- Someone already listed (same email, or same name and phone when there is no email) stops
  the import. Import does not update resources.

## Rules worth knowing

- Staff cannot type in their own times. They ask for a correction under My attendance & leave
  (last 62 days, with a reason); someone with Employees edit approves it under Attendance.
  Nobody approves their own, except an administrator.
- **HR, Leave calendar** shows holidays, weekly days off and leave. People see their own leave;
  those with Employees view see everyone's.
- Nobody but an administrator approves their own leave, cancels it once taken, corrects their
  own attendance or changes their own joining date, leaving date or attendance tracking.
- Only an administrator changes another person's password or email, reactivates them, or
  gives the Salaries or Employees edit permission.
- A punch in left open for 20 hours shows as a missing punch-out and counts no hours.
- Leave is asked for per calendar year; weekly days off and holidays are not counted.
  Going over an allowance is shown but not blocked. Unused days are not carried forward.
- A resource cannot have two active deployments in the same period.
- An active deployment past its end date is flagged; nobody is moved to "ended" for you.
- PO reminders go to the PO's owner and the administrators, in the app and by email (email
  only once a mailbox is connected). Reminders are sent by the server's scheduled jobs.
- Anyone who can see resources, vendors or POs also sees client names on those screens,
  even without the Customers permission.
- Attendance is a button: no location, device or biometric check.

## Not included

Shifts, late or overtime rules, leave carry-forward and monthly accrual, import of vendors'
details, purchase orders, deployments or past leave, and CV parsing.

## Personal data

Employee and candidate records hold personal details and documents. Backups are not
encrypted by the system (see [hosting.md](hosting.md)), and there is no automatic deletion
of old records.
