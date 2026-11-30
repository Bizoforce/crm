// Connects the mail queue to an SMTP server, signing in with a password or with OAuth.
import nodemailer from 'nodemailer';
import { one, query } from './db.js';
import { setTransport } from './mail.js';
import { mailTarget } from './netguard.js';
import { decrypt, encrypt } from './secrets.js';
import { webOrigin } from './tenant.js';

export type Provider = 'google' | 'microsoft';

export interface MailSettings {
  enabled: boolean;
  host: string;
  port: number;
  encryption: 'tls' | 'ssl' | 'none';
  username: string;
  passwordEnc: string;
  fromEmail: string;
  fromName: string;
  bcc: string;
  signature: string;
  authMethod: 'password' | Provider;
  clientId: string;
  clientSecretEnc: string;
  refreshTokenEnc: string;
  tenant: string;
}

/** Fixed addresses for each provider. Tests point them at local stand-ins. */
export const PROVIDERS = {
  google: {
    host: 'smtp.gmail.com',
    port: 587,
    encryption: 'tls' as MailSettings['encryption'],
    scope: 'https://mail.google.com/',
    authorizeUrl: (_tenant: string) => 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: (_tenant: string) => 'https://oauth2.googleapis.com/token',
  },
  microsoft: {
    host: 'smtp.office365.com',
    port: 587,
    encryption: 'tls' as MailSettings['encryption'],
    scope: 'offline_access https://outlook.office.com/SMTP.Send',
    authorizeUrl: (tenant: string) => `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`,
    tokenUrl: (tenant: string) => `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`,
  },
};

export const redirectUri = () => `${webOrigin()}/api/mail/oauth/callback`;

export interface Tokens {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
}

export async function requestTokens(provider: Provider, tenant: string, form: Record<string, string>): Promise<Tokens> {
  const response = await fetch(PROVIDERS[provider].tokenUrl(tenant || 'common'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form),
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await response.json().catch(() => ({}))) as Tokens & { error?: string; error_description?: string };
  if (!response.ok || !body.access_token) {
    throw new Error((body.error_description || body.error || `Sign-in failed (${response.status})`).split('\n')[0].slice(0, 200));
  }
  return body;
}

export const readMailSettings = () =>
  one<MailSettings>(
    `SELECT enabled, host, port, encryption, username, password_enc AS "passwordEnc", from_email AS "fromEmail",
       from_name AS "fromName", bcc, signature, auth_method AS "authMethod", client_id AS "clientId",
       client_secret_enc AS "clientSecretEnc", refresh_token_enc AS "refreshTokenEnc", tenant FROM mail_settings`,
  );

export async function saveMailSettings(s: MailSettings) {
  await query(
    `INSERT INTO mail_settings (id, enabled, host, port, encryption, username, password_enc, from_email, from_name, bcc, signature,
       auth_method, client_id, client_secret_enc, refresh_token_enc, tenant)
     VALUES (1, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
     ON CONFLICT (id) DO UPDATE SET enabled = $1, host = $2, port = $3, encryption = $4, username = $5, password_enc = $6,
       from_email = $7, from_name = $8, bcc = $9, signature = $10, auth_method = $11, client_id = $12,
       client_secret_enc = $13, refresh_token_enc = $14, tenant = $15`,
    [s.enabled, s.host, s.port, s.encryption, s.username, s.passwordEnc, s.fromEmail, s.fromName, s.bcc, s.signature,
      s.authMethod, s.clientId, s.clientSecretEnc, s.refreshTokenEnc, s.tenant],
  );
  await connectMail();
}

/** Gets short-lived access tokens, keeping one until shortly before it runs out. */
export function accessTokens(settings: MailSettings) {
  let refresh = decrypt(settings.refreshTokenEnc);
  let cached: { token: string; until: number } | null = null;
  return async () => {
    if (cached && cached.until > Date.now()) return cached.token;
    const tokens = await requestTokens(settings.authMethod as Provider, settings.tenant, {
      grant_type: 'refresh_token',
      refresh_token: refresh,
      client_id: settings.clientId,
      client_secret: decrypt(settings.clientSecretEnc),
    });
    // Microsoft hands out a new refresh token as it goes; the latest one has to be kept.
    if (tokens.refresh_token && tokens.refresh_token !== refresh) {
      refresh = tokens.refresh_token;
      await query('UPDATE mail_settings SET refresh_token_enc = $1 WHERE client_id = $2', [encrypt(refresh), settings.clientId]);
    }
    cached = { token: tokens.access_token, until: Date.now() + ((tokens.expires_in ?? 3600) - 120) * 1000 };
    return cached.token;
  };
}

const escape = (value: string) => value.replace(/[&<>"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char]!);

/** The plain message as simple HTML: escaped, with its own web addresses made clickable. */
export const asHtml = (body: string) =>
  `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5;color:#0f172a;max-width:640px">${escape(body)
    .replace(/https?:\/\/[^\s<]+/g, (url) => `<a href="${url}">${url}</a>`)
    .replace(/\n/g, '<br>')}</div>`;

export function sender(settings: MailSettings) {
  const base = {
    host: settings.host,
    port: settings.port,
    // 'ssl' encrypts from the first byte; 'tls' must upgrade with STARTTLS or the send fails.
    secure: settings.encryption === 'ssl',
    requireTLS: settings.encryption === 'tls',
    ignoreTLS: settings.encryption === 'none',
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
    // Never read local files or fetch web addresses on behalf of a message.
    disableFileAccess: true,
    disableUrlAccess: true,
  };
  const token = settings.authMethod === 'password' ? null : accessTokens(settings);
  const password =
    !token && settings.username
      ? { user: settings.username, pass: settings.passwordEnc ? decrypt(settings.passwordEnc) : '' }
      : undefined;

  return async (message: { to: string; subject: string; body: string; attachments?: { filename: string; content: Buffer }[]; cc?: string[] }) => {
    const auth = token ? { type: 'OAuth2' as const, user: settings.username, accessToken: await token() } : password;
    const text = settings.signature ? `${message.body}\n\n${settings.signature}` : message.body;
    const target = await mailTarget(base.host, base.port);
    // The certificate is still checked against the name, though the connection goes to an address.
    await nodemailer.createTransport({ ...base, host: target.host, tls: target.servername ? { servername: target.servername } : undefined, auth }).sendMail({
      from: { name: settings.fromName, address: settings.fromEmail },
      to: message.to,
      cc: message.cc?.length ? message.cc : undefined,
      bcc: settings.bcc || undefined,
      subject: message.subject,
      text,
      html: asHtml(text),
      attachments: message.attachments,
    });
  };
}

/** Turns a mail server's error into something a person can act on. */
export function explain(error: unknown) {
  const { code, message = '' } = error as { code?: string; message?: string };
  const detail = message.slice(0, 200);
  if (code === 'EAUTH') return `The mail server refused the sign-in. Gmail needs an app password, not your normal one. (${detail})`;
  if (code === 'ETIMEDOUT' || code === 'ECONNECTION' || code === 'ESOCKET' || code === 'EDNS') {
    return `Could not reach the mail server. Check the server name, port and encryption. (${detail})`;
  }
  return `Could not send: ${detail}`;
}

export const testMessage = { subject: 'CRM test message', body: 'If you can read this, outgoing mail is working.' };

/** Call at start-up and after the settings change. */
export async function connectMail() {
  const settings = await readMailSettings();
  setTransport(settings?.enabled ? sender(settings) : null);
}
