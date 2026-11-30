// Setting up the outgoing mailbox. Administrators only: it holds passwords and tokens.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { randomToken, sha256 } from '../lib/crypto.js';
import { one, query } from '../lib/db.js';
import { HttpError, logActivity, requireActor } from '../lib/http.js';
import { text } from '../lib/records.js';
import { encrypt, decrypt } from '../lib/secrets.js';
import {
  explain,
  PROVIDERS,
  readMailSettings,
  redirectUri,
  requestTokens,
  saveMailSettings,
  sender,
  testMessage,
  type MailSettings,
  type Provider,
} from '../lib/smtp.js';
import { readIntegration } from '../lib/integrations.js';
import { microsoftReadScope } from './inbox.js';
import { webOrigin } from '../lib/tenant.js';

const passwordSchema = z.strictObject({
  host: z.string().trim().min(1).max(200).regex(/^[A-Za-z0-9.-]+$/, 'Enter a server name such as smtp.gmail.com'),
  port: z.number().int().min(1).max(65535),
  encryption: z.enum(['tls', 'ssl', 'none']),
  username: z.string().trim().max(200).default(''),
  // Left out or empty keeps the saved password.
  password: z.string().max(500).default(''),
  fromEmail: z.email(),
  fromName: text(100).default(''),
  bcc: z.union([z.literal(''), z.email()]).default(''),
  signature: text(2000).default(''),
  testTo: z.email(),
});

const oauthSchema = z.strictObject({
  provider: z.enum(['google', 'microsoft']),
  clientId: z.string().trim().min(5).max(300),
  clientSecret: z.string().trim().min(5).max(500),
  tenant: z.string().trim().max(100).regex(/^[A-Za-z0-9.-]*$/, 'Use the directory (tenant) ID').default(''),
  fromEmail: z.email(),
  fromName: text(100).default(''),
});

const limited = { config: { rateLimit: { max: 10, timeWindow: '10 minutes' } } };

function requireAdmin(request: FastifyRequest) {
  const actor = requireActor(request);
  if (!actor.isAdmin) throw new HttpError(403, 'Only an administrator can set up the mail connection');
  return actor;
}

/** Builds password settings, reusing the stored password only for the same server and user. */
async function passwordSettings(input: z.infer<typeof passwordSchema>): Promise<MailSettings> {
  const { password, testTo: _testTo, ...data } = input;
  const saved = await readMailSettings();
  const sameServer = saved?.host.toLowerCase() === data.host.toLowerCase() && saved.username === data.username;
  // Otherwise someone could point the saved password at a server of their own.
  if (!password && saved?.passwordEnc && !sameServer && data.username) {
    throw new HttpError(400, 'The server or username changed. Type the password again.');
  }
  if (data.encryption === 'none' && data.username && !['localhost', '127.0.0.1'].includes(data.host)) {
    throw new HttpError(400, 'Choose TLS or SSL: without encryption the password would be sent in the clear');
  }
  // Google shows app passwords in groups of four with spaces that are not part of them.
  const typed = data.host.toLowerCase() === 'smtp.gmail.com' ? password.replace(/\s+/g, '') : password;
  const passwordEnc = !data.username ? '' : typed ? encrypt(typed) : sameServer ? (saved?.passwordEnc ?? '') : '';
  if (data.username && !passwordEnc) throw new HttpError(400, 'Type the mail password');
  return { ...data, enabled: true, passwordEnc, authMethod: 'password', clientId: '', clientSecretEnc: '', refreshTokenEnc: '', tenant: '' };
}

export async function mailConnectionRoutes(app: FastifyInstance) {
  app.get('/connection', async (request) => {
    requireAdmin(request);
    const saved = await readMailSettings();
    if (!saved) return { redirectUri: redirectUri(), settings: null };
    // Passwords, secrets and tokens never leave the server.
    const { passwordEnc, clientSecretEnc: _secret, refreshTokenEnc: _token, ...settings } = saved;
    return { redirectUri: redirectUri(), settings: { ...settings, hasPassword: !!passwordEnc } };
  });

  /** Sends a test with the typed details; saves and switches sending on only if it arrives. */
  app.post('/connect', limited, async (request) => {
    const actor = requireAdmin(request);
    const input = passwordSchema.parse(request.body);
    const settings = await passwordSettings(input);
    try {
      await sender(settings)({ to: input.testTo, ...testMessage });
    } catch (error) {
      throw new HttpError(400, explain(error));
    }
    await saveMailSettings(settings);
    await logActivity(actor.id, 'email.connected', `${settings.host} as ${settings.fromEmail}`);
    return { ok: true };
  });

  app.post('/test', limited, async (request) => {
    const actor = requireAdmin(request);
    const { to } = z.strictObject({ to: z.email() }).parse(request.body);
    const saved = await readMailSettings();
    if (!saved) throw new HttpError(409, 'Connect a mailbox first');
    try {
      await sender(saved)({ to, ...testMessage });
    } catch (error) {
      throw new HttpError(400, explain(error));
    }
    await logActivity(actor.id, 'email.test_sent', to);
    return { ok: true };
  });

  app.post('/sending', async (request) => {
    const actor = requireAdmin(request);
    const { enabled } = z.strictObject({ enabled: z.boolean() }).parse(request.body);
    const saved = await readMailSettings();
    if (!saved) throw new HttpError(409, 'Connect a mailbox first');
    await saveMailSettings({ ...saved, enabled });
    await logActivity(actor.id, enabled ? 'email.sending_on' : 'email.sending_off');
    return { ok: true };
  });

  /** Returns the provider's sign-in address. Nothing is saved until the person comes back. */
  app.post('/oauth/start', limited, async (request) => {
    const actor = requireAdmin(request);
    const data = oauthSchema.parse(request.body);
    const state = randomToken();
    const verifier = randomToken();
    await query('DELETE FROM mail_oauth_pending WHERE expires_at < now() OR staff_id = $1', [actor.id]);
    await query(
      `INSERT INTO mail_oauth_pending (state_hash, staff_id, provider, client_id, client_secret_enc, tenant, from_email, from_name, verifier, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now() + interval '15 minutes')`,
      [sha256(state), actor.id, data.provider, data.clientId, encrypt(data.clientSecret), data.tenant, data.fromEmail, data.fromName, verifier],
    );
    const provider = PROVIDERS[data.provider];
    const url = new URL(provider.authorizeUrl(data.tenant || 'common'));
    url.search = new URLSearchParams({
      client_id: data.clientId,
      redirect_uri: redirectUri(),
      response_type: 'code',
      // Reading incoming mail with the same sign-in needs one more permission, asked only if chosen.
      scope: data.provider === 'microsoft' && (await readIntegration('inbox'))?.config.auth === 'sending' ? microsoftReadScope : provider.scope,
      state,
      login_hint: data.fromEmail,
      code_challenge: Buffer.from(sha256(verifier), 'hex').toString('base64url'),
      code_challenge_method: 'S256',
      // Google only returns a long-lived token when asked like this.
      ...(data.provider === 'google' ? { access_type: 'offline', prompt: 'consent' } : { prompt: 'select_account' }),
    }).toString();
    return { url: url.toString() };
  });

  /** Where the provider sends the person back. Ends on the Email screen with the outcome. */
  app.get('/oauth/callback', async (request, reply) => {
    const back = (params: Record<string, string>) => reply.redirect(`${webOrigin()}/email?${new URLSearchParams(params)}`);
    const actor = request.actor;
    if (!actor?.isAdmin) return back({ error: 'Sign in as an administrator, then connect again.' });
    const { state, code, error } = z
      .object({ state: z.string().max(200).optional(), code: z.string().max(4000).optional(), error: z.string().max(200).optional() })
      .parse(request.query);

    // The state is used once and only by the person who started it.
    const pending = state
      ? await one<{ provider: Provider; clientId: string; secret: string; tenant: string; fromEmail: string; fromName: string; verifier: string }>(
          `DELETE FROM mail_oauth_pending WHERE state_hash = $1 AND staff_id = $2 AND expires_at > now()
           RETURNING provider, client_id AS "clientId", client_secret_enc AS secret, tenant, from_email AS "fromEmail",
             from_name AS "fromName", verifier`,
          [sha256(state), actor.id],
        )
      : undefined;
    if (!pending) return back({ error: 'That sign-in expired. Please start again.' });
    if (error || !code) return back({ error: `The sign-in was not completed (${error ?? 'no code'}).` });

    try {
      const tokens = await requestTokens(pending.provider, pending.tenant, {
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri(),
        client_id: pending.clientId,
        client_secret: decrypt(pending.secret),
        code_verifier: pending.verifier,
      });
      if (!tokens.refresh_token) throw new Error('The provider did not allow offline access');
      const provider = PROVIDERS[pending.provider];
      const previous = await readMailSettings();
      const settings: MailSettings = {
        enabled: true,
        host: provider.host,
        port: provider.port,
        encryption: provider.encryption,
        username: pending.fromEmail,
        passwordEnc: '',
        fromEmail: pending.fromEmail,
        fromName: pending.fromName,
        bcc: previous?.bcc ?? '',
        signature: previous?.signature ?? '',
        authMethod: pending.provider,
        clientId: pending.clientId,
        clientSecretEnc: pending.secret,
        refreshTokenEnc: encrypt(tokens.refresh_token),
        tenant: pending.tenant,
      };
      // Save first: sending a test may hand back a newer refresh token to store.
      let problem = '';
      await saveMailSettings({ ...settings, enabled: false });
      try {
        await sender(settings)({ to: pending.fromEmail, ...testMessage });
      } catch (failure) {
        problem = explain(failure);
      }
      if (problem) return back({ error: `Signed in, but the test message failed. Sending is off. ${problem}` });
      const stored = (await readMailSettings())!;
      await saveMailSettings({ ...stored, enabled: true });
      await logActivity(actor.id, 'email.connected', `${pending.provider} as ${pending.fromEmail}`);
      return back({ connected: pending.fromEmail });
    } catch (failure) {
      return back({ error: (failure as Error).message.slice(0, 250) });
    }
  });
}
