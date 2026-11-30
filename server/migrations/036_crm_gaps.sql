-- Gaps filled in everyday CRM work.

ALTER TABLE staff
  ADD COLUMN phone               text    NOT NULL DEFAULT '',
  ADD COLUMN last_login_at       timestamptz,
  -- Whether notifications are also emailed. Off until the person turns it on.
  ADD COLUMN email_notifications boolean NOT NULL DEFAULT false;

ALTER TABLE leads ADD COLUMN last_contacted_at timestamptz;
-- Entries typed by a person, as opposed to those the system writes by itself.
ALTER TABLE lead_events ADD COLUMN manual boolean NOT NULL DEFAULT false;

ALTER TABLE events
  ADD COLUMN start_time  time,
  ADD COLUMN end_time    time,
  ADD COLUMN description text NOT NULL DEFAULT '';

ALTER TABLE reminders
  ADD COLUMN document_id integer REFERENCES documents (id) ON DELETE CASCADE,
  ADD COLUMN expense_id  integer REFERENCES expenses (id) ON DELETE CASCADE,
  ADD COLUMN contract_id integer REFERENCES contracts (id) ON DELETE CASCADE;

ALTER TABLE tasks ADD COLUMN ticket_id integer REFERENCES tickets (id) ON DELETE SET NULL;

ALTER TABLE ticket_replies ADD COLUMN edited_at timestamptz;

ALTER TABLE attachments ADD COLUMN uploaded_by_contact integer REFERENCES contacts (id) ON DELETE SET NULL;

ALTER TABLE todos ADD COLUMN position integer NOT NULL DEFAULT 0;

ALTER TABLE kb_articles ADD COLUMN views integer NOT NULL DEFAULT 0;

-- Each person pins their own projects.
CREATE TABLE project_pins (
  staff_id   integer NOT NULL REFERENCES staff (id) ON DELETE CASCADE,
  project_id integer NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  PRIMARY KEY (staff_id, project_id)
);

INSERT INTO email_templates (key, label, fields, subject, body) VALUES
  ('staff_notification', 'Notification to staff', 'name, text, url',
   '{{text}}',
   E'Hello {{name}},\n\n{{text}}\n\nOpen it here: {{url}}\n\nYou can turn these emails off on your profile page.'),
  ('staff_welcome', 'Welcome to a new staff member', 'name, company, email, url',
   'Your {{company}} CRM account',
   E'Hello {{name}},\n\nAn account was created for you. Sign in with {{email}} here:\n{{url}}\n\nYour password is not sent by email. Ask the person who created your account for it, or use "Forgot password" on the sign-in page.\n\n{{company}}')
ON CONFLICT (key) DO NOTHING;
