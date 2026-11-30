-- Invoices and expenses that repeat. The source record carries the schedule; copies do not repeat.
ALTER TABLE documents
  ADD COLUMN repeat_every  integer CHECK (repeat_every BETWEEN 1 AND 365),
  ADD COLUMN repeat_unit   text    CHECK (repeat_unit IN ('day', 'week', 'month', 'year')),
  ADD COLUMN repeat_anchor date,
  ADD COLUMN repeat_count  integer NOT NULL DEFAULT 0,
  ADD COLUMN repeat_until  date,
  ADD COLUMN repeated_from integer REFERENCES documents (id) ON DELETE SET NULL,
  -- No overdue reminder emails for this invoice.
  ADD COLUMN no_reminders  boolean NOT NULL DEFAULT false;

ALTER TABLE expenses
  ADD COLUMN repeat_every  integer CHECK (repeat_every BETWEEN 1 AND 365),
  ADD COLUMN repeat_unit   text    CHECK (repeat_unit IN ('day', 'week', 'month', 'year')),
  ADD COLUMN repeat_anchor date,
  ADD COLUMN repeat_count  integer NOT NULL DEFAULT 0,
  ADD COLUMN repeat_until  date,
  ADD COLUMN repeated_from integer REFERENCES expenses (id) ON DELETE SET NULL;
