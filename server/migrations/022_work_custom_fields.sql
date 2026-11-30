ALTER TABLE custom_fields DROP CONSTRAINT custom_fields_entity_check;
ALTER TABLE custom_fields ADD CONSTRAINT custom_fields_entity_check CHECK (entity IN ('customer', 'contact', 'lead', 'project', 'task'));
ALTER TABLE projects ADD COLUMN custom jsonb NOT NULL DEFAULT '{}';
ALTER TABLE tasks ADD COLUMN custom jsonb NOT NULL DEFAULT '{}';
