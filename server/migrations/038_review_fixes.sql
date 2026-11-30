-- Portal access that staff took away is not given back by the customer's own contacts.
ALTER TABLE contacts ADD COLUMN portal_blocked boolean NOT NULL DEFAULT false;

-- A link to choose a password does not survive a change of who is the primary contact.
CREATE FUNCTION drop_setup_link_on_primary_change() RETURNS trigger LANGUAGE plpgsql AS
  $$ BEGIN NEW.setup_token_hash := NULL; NEW.setup_expires_at := NULL; RETURN NEW; END $$;
CREATE TRIGGER contacts_primary_change BEFORE UPDATE OF is_primary ON contacts
  FOR EACH ROW WHEN (OLD.is_primary IS DISTINCT FROM NEW.is_primary)
  EXECUTE FUNCTION drop_setup_link_on_primary_change();

-- Who wrote a portal message, so that names (which can be changed) decide nothing.
ALTER TABLE ticket_replies ADD COLUMN author_contact_id integer REFERENCES contacts (id) ON DELETE SET NULL;

-- An interview reminder belongs to its submission, and goes or moves with it.
ALTER TABLE reminders ADD COLUMN submission_id integer REFERENCES submissions (id) ON DELETE CASCADE;
