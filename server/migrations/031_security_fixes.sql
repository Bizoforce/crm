-- An online payment remembers whose invoice it was for and which keys created the order, so
-- later edits to either cannot misdirect or strand money.
ALTER TABLE payment_attempts
  ADD COLUMN customer_id     integer,
  ADD COLUMN config_enc      text,
  ADD COLUMN last_checked_at timestamptz;
-- 'test': a test-mode payment seen on the live system; nothing was recorded.
ALTER TABLE payment_attempts DROP CONSTRAINT payment_attempts_status_check;
ALTER TABLE payment_attempts ADD CONSTRAINT payment_attempts_status_check
  CHECK (status IN ('pending', 'paid', 'review', 'handled', 'failed', 'test'));

ALTER TABLE inbound_messages ADD COLUMN attempts integer NOT NULL DEFAULT 1;

-- A portal setup link stops working once the contact's password or email changes.
CREATE FUNCTION drop_contact_setup() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.password_hash IS DISTINCT FROM OLD.password_hash OR NEW.email IS DISTINCT FROM OLD.email THEN
    NEW.setup_token_hash := NULL;
    NEW.setup_expires_at := NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER contacts_drop_setup BEFORE UPDATE ON contacts FOR EACH ROW EXECUTE FUNCTION drop_contact_setup();
