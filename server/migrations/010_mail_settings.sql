-- One row: how outgoing mail is sent. The password is stored encrypted.
CREATE TABLE mail_settings (
  id           integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  enabled      boolean NOT NULL DEFAULT false,
  host         text    NOT NULL,
  port         integer NOT NULL CHECK (port BETWEEN 1 AND 65535),
  encryption   text    NOT NULL CHECK (encryption IN ('tls', 'ssl', 'none')),
  username     text    NOT NULL DEFAULT '',
  password_enc text    NOT NULL DEFAULT '',
  from_email   text    NOT NULL,
  from_name    text    NOT NULL DEFAULT '',
  bcc          text    NOT NULL DEFAULT '',
  signature    text    NOT NULL DEFAULT ''
);
