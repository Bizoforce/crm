ALTER TABLE projects
  ADD COLUMN billing_type text NOT NULL DEFAULT 'none' CHECK (billing_type IN ('none', 'fixed', 'project_hours', 'task_hours')),
  -- The whole price for 'fixed'; the price per hour for 'project_hours'.
  ADD COLUMN billing_rate numeric(15,2) NOT NULL DEFAULT 0 CHECK (billing_rate >= 0),
  ADD COLUMN currency_id  integer REFERENCES currencies (id) ON DELETE RESTRICT;

ALTER TABLE tasks
  ADD COLUMN billable    boolean       NOT NULL DEFAULT true,
  ADD COLUMN hourly_rate numeric(15,2) NOT NULL DEFAULT 0 CHECK (hourly_rate >= 0);

-- Deleting a draft invoice makes its time billable again.
ALTER TABLE time_entries ADD COLUMN invoice_id integer REFERENCES documents (id) ON DELETE SET NULL;
ALTER TABLE documents ADD COLUMN project_id integer REFERENCES projects (id) ON DELETE SET NULL;
CREATE INDEX documents_project_idx ON documents (project_id) WHERE project_id IS NOT NULL;
