-- When set, this person's permissions replace their role's. NULL means "follow the role".
ALTER TABLE staff ADD COLUMN permissions jsonb;
