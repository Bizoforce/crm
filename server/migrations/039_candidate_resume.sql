-- Which of a candidate's files is the resume. Only candidate files are ever marked.
ALTER TABLE attachments ADD COLUMN resume boolean NOT NULL DEFAULT false;
ALTER TABLE attachments ADD CONSTRAINT attachments_resume_is_candidates CHECK (NOT resume OR candidate_id IS NOT NULL);
