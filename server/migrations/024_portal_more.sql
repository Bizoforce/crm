-- Files are private to staff unless someone chooses to show them to the customer.
ALTER TABLE attachments ADD COLUMN shared boolean NOT NULL DEFAULT false;
ALTER TABLE projects ADD COLUMN portal_visible boolean NOT NULL DEFAULT true;
-- A staff member looking at the portal as a contact. Such a session can read but never change.
ALTER TABLE portal_sessions ADD COLUMN preview boolean NOT NULL DEFAULT false;
