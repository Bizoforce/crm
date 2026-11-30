-- Sales and money: numbering, extra document details, payment details, contracts,
-- reminders, estimate requests and subscriptions.

-- A number is written once, from the prefix, the counter and the padding in force when the
-- document was made. Two documents of a kind can never read the same, even if the counter is moved.
ALTER TABLE documents
  ADD COLUMN padding           smallint NOT NULL DEFAULT 6 CHECK (padding BETWEEN 1 AND 10),
  ADD COLUMN sales_person_id   integer  REFERENCES staff (id) ON DELETE SET NULL,
  -- Addresses typed for this document only. Empty means the customer's own.
  ADD COLUMN billing_override  text     NOT NULL DEFAULT '',
  ADD COLUMN shipping_override text     NOT NULL DEFAULT '',
  -- Staff only: never printed or shown outside.
  ADD COLUMN internal_note     text     NOT NULL DEFAULT '',
  -- Long wording of a proposal.
  ADD COLUMN body              text     NOT NULL DEFAULT '',
  ADD COLUMN repeat_auto_send  boolean  NOT NULL DEFAULT false,
  -- The project was linked by hand, so it may be unlinked. One raised by project billing stays.
  ADD COLUMN project_by_hand   boolean  NOT NULL DEFAULT false;
ALTER TABLE documents ADD COLUMN full_number text GENERATED ALWAYS AS
  (prefix || CASE WHEN length(number::text) >= padding THEN number::text ELSE lpad(number::text, padding::int, '0') END) STORED;
ALTER TABLE documents DROP CONSTRAINT documents_kind_number_key;
ALTER TABLE documents ADD CONSTRAINT documents_full_number_key UNIQUE (kind, full_number);
CREATE INDEX documents_sales_person_idx ON documents (sales_person_id) WHERE sales_person_id IS NOT NULL;

ALTER TABLE document_lines ADD COLUMN hsn text NOT NULL DEFAULT '';
ALTER TABLE items ADD COLUMN hsn text NOT NULL DEFAULT '';

ALTER TABLE payments ADD COLUMN note text NOT NULL DEFAULT '';
ALTER TABLE payment_modes
  ADD COLUMN description text    NOT NULL DEFAULT '',
  ADD COLUMN on_invoice  boolean NOT NULL DEFAULT false;

ALTER TABLE expenses
  ADD COLUMN title        text NOT NULL DEFAULT '',
  ADD COLUMN payment_mode text NOT NULL DEFAULT '';

ALTER TABLE contracts
  ADD COLUMN sent_at         timestamptz,
  ADD COLUMN signed_on_paper boolean NOT NULL DEFAULT false;

ALTER TABLE estimate_requests
  ADD COLUMN file_name   text,
  ADD COLUMN file_stored text,
  ADD COLUMN document_id integer REFERENCES documents (id) ON DELETE SET NULL;

-- interval_months holds the count; this says whether it counts months or weeks.
ALTER TABLE subscriptions ADD COLUMN interval_unit text NOT NULL DEFAULT 'month' CHECK (interval_unit IN ('month', 'week'));

-- Private view links that were emailed. Only a hash of each is kept. Sending again adds one,
-- so a link already in someone's inbox keeps working until it expires.
CREATE TABLE document_links (
  token_hash  text        PRIMARY KEY,
  document_id integer     NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
  expires_at  timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX document_links_document_idx ON document_links (document_id);

INSERT INTO email_templates (key, label, fields, subject, body) VALUES
  ('payment_receipt', 'Payment receipt', 'name, company, number, amount, receipt, portalUrl',
   'Receipt for your payment on invoice {{number}}',
   E'Hello {{name}},\n\nWe have received {{amount}} for invoice {{number}}. Receipt number: {{receipt}}.\n\nThank you,\n{{company}}'),
  ('invoice_due_soon', 'Invoice due soon', 'name, company, number, balance, dueDate, portalUrl',
   'Invoice {{number}} is due on {{dueDate}}',
   E'Hello {{name}},\n\nInvoice {{number}} is due on {{dueDate}}. The balance is {{balance}}.\nYou can see it here: {{portalUrl}}\n\n{{company}}'),
  ('proposal_expiring', 'Proposal about to expire', 'name, company, number, total, dueDate, portalUrl',
   'Proposal {{number}} is open until {{dueDate}}',
   E'Hello {{name}},\n\nProposal {{number}} for {{total}} is open until {{dueDate}}.\nPlease let us know your answer.\n\n{{company}}'),
  ('contract_expiring', 'Contract about to end', 'name, company, subject, endDate, portalUrl',
   'Contract "{{subject}}" ends on {{endDate}}',
   E'Hello {{name}},\n\nThe contract "{{subject}}" ends on {{endDate}}. Please get in touch if you would like to renew it.\n\n{{company}}'),
  ('contract_unsigned', 'Contract waiting for a signature', 'name, company, subject, portalUrl',
   'Waiting for your signature: {{subject}}',
   E'Hello {{name}},\n\nThe contract "{{subject}}" is still waiting for your signature. Please use the signing link we sent you, or your customer portal: {{portalUrl}}\n\n{{company}}'),
  -- Says nothing the sender of the form typed, so the form cannot be used to mail their words to others.
  ('estimate_request_received', 'Estimate request received', 'company',
   'We have received your request',
   E'Hello,\n\nThank you for asking {{company}} for an estimate. We have received your request and will get back to you.\n\n{{company}}');
