-- "Sign in with Google / Microsoft" for outgoing mail. Secrets and tokens are encrypted.
ALTER TABLE mail_settings
  ADD COLUMN auth_method       text NOT NULL DEFAULT 'password' CHECK (auth_method IN ('password', 'google', 'microsoft')),
  ADD COLUMN client_id         text NOT NULL DEFAULT '',
  ADD COLUMN client_secret_enc text NOT NULL DEFAULT '',
  ADD COLUMN refresh_token_enc text NOT NULL DEFAULT '',
  ADD COLUMN tenant            text NOT NULL DEFAULT '';

-- A sign-in that has been started and is waiting for the provider to send the person back.
CREATE TABLE mail_oauth_pending (
  state_hash        text        PRIMARY KEY,
  staff_id          integer     NOT NULL REFERENCES staff (id) ON DELETE CASCADE,
  provider          text        NOT NULL CHECK (provider IN ('google', 'microsoft')),
  client_id         text        NOT NULL,
  client_secret_enc text        NOT NULL,
  tenant            text        NOT NULL DEFAULT '',
  from_email        text        NOT NULL,
  from_name         text        NOT NULL DEFAULT '',
  verifier          text        NOT NULL,
  expires_at        timestamptz NOT NULL
);
