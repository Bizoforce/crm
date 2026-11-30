-- A draft to be marked sent and emailed on this day.
ALTER TABLE documents ADD COLUMN send_on date;
-- A drawn signature (PNG as a data URL), alongside the typed name already recorded.
ALTER TABLE documents ADD COLUMN signature_image text;
ALTER TABLE contracts ADD COLUMN signature_image text;
-- The tax included in an expense's amount, for records and reports.
ALTER TABLE expenses ADD COLUMN tax_amount numeric(15,2) NOT NULL DEFAULT 0 CHECK (tax_amount >= 0 AND tax_amount <= amount);
