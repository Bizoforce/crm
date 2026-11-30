-- What kind of document an employee's file is. Empty for files added before there were kinds,
-- and for files on other records.
ALTER TABLE attachments ADD COLUMN category text NOT NULL DEFAULT '';
