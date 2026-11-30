-- Optional separate addresses. Empty means "use the main address" (billing) or "none" (shipping).
ALTER TABLE customers
  ADD COLUMN billing_address  text NOT NULL DEFAULT '',
  ADD COLUMN shipping_address text NOT NULL DEFAULT '';

-- Documents keep what the address was when they were written, like the rest of the client details.
ALTER TABLE documents ADD COLUMN ship_to text NOT NULL DEFAULT '';

-- Forgotten staff passwords. Only a hash of the emailed link is kept.
ALTER TABLE staff
  ADD COLUMN reset_token_hash text UNIQUE,
  ADD COLUMN reset_expires_at timestamptz;

-- A link stops working once the password, email or active state changes, however it changes.
CREATE FUNCTION drop_staff_reset() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.password_hash <> OLD.password_hash OR NEW.email <> OLD.email OR NEW.active <> OLD.active THEN
    NEW.reset_token_hash := NULL;
    NEW.reset_expires_at := NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER staff_drop_reset BEFORE UPDATE ON staff FOR EACH ROW EXECUTE FUNCTION drop_staff_reset();
