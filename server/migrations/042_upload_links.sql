-- A private link on which an employee or a candidate adds their own documents without signing in.
-- Only the key's hash is kept. A link stops by date, when turned off, or when replaced.
CREATE TABLE upload_links (
  id           integer     GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  token_hash   text        NOT NULL UNIQUE,
  employee_id  integer     REFERENCES staff (id) ON DELETE CASCADE,
  candidate_id integer     REFERENCES candidates (id) ON DELETE CASCADE,
  created_by   integer     REFERENCES staff (id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  CHECK (num_nonnulls(employee_id, candidate_id) = 1)
);

-- Which files arrived through a link, that is, from the person themselves.
ALTER TABLE attachments ADD COLUMN upload_link_id integer REFERENCES upload_links (id) ON DELETE SET NULL;
