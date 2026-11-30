ALTER TABLE notes ADD COLUMN project_id integer REFERENCES projects (id) ON DELETE CASCADE;
ALTER TABLE notes DROP CONSTRAINT notes_check;
ALTER TABLE notes ADD CONSTRAINT notes_check CHECK (num_nonnulls(lead_id, customer_id, project_id) = 1);
