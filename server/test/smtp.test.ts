// Sends through a tiny SMTP server running inside the test, so nothing leaves this computer.
import assert from 'node:assert/strict';
import net from 'node:net';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/lib/crypto.js';
import { migrate, one, pool, query } from '../src/lib/db.js';
import { deliverQueued, queueEmail, setTransport } from '../src/lib/mail.js';
import { decrypt, encrypt } from '../src/lib/secrets.js';
import { PROVIDERS } from '../src/lib/smtp.js';

let app: Awaited<ReturnType<typeof buildApp>>;
let server: net.Server;
let port: number;
const received: { recipients: string[]; data: string }[] = [];
const logins: string[] = [];
const password = 'test-password-123';
const cookies: Record<string, string> = {};

function fakeSmtp() {
  return net.createServer((socket) => {
    let inData = false;
    let message = { recipients: [] as string[], data: '' };
    let buffer = '';
    socket.write('220 test\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk.toString();
      let end: number;
      while ((end = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            received.push(message);
            message = { recipients: [], data: '' };
            socket.write('250 stored\r\n');
          } else message.data += `${line}\n`;
        } else if (/^(EHLO|HELO)/i.test(line)) socket.write('250-test\r\n250 AUTH XOAUTH2 PLAIN\r\n');
        else if (/^AUTH XOAUTH2 /i.test(line)) {
          logins.push(Buffer.from(line.split(' ')[2], 'base64').toString());
          socket.write('235 ok\r\n');
        } else if (/^AUTH /i.test(line)) socket.write('235 ok\r\n');
        else if (/^RCPT TO:/i.test(line)) {
          message.recipients.push(line.slice(8).replace(/[<>]/g, ''));
          socket.write('250 ok\r\n');
        } else if (/^DATA/i.test(line)) {
          inData = true;
          socket.write('354 go\r\n');
        } else if (/^QUIT/i.test(line)) socket.end('221 bye\r\n');
        else socket.write('250 ok\r\n');
      }
    });
  });
}

async function call(who: string, method: 'GET' | 'POST', url: string, payload?: object) {
  const response = await app.inject({ method, url: `/api/mail${url}`, payload, headers: { cookie: cookies[who] } });
  return { status: response.statusCode, body: response.json() };
}

const connection = (extra: object = {}) => ({
  host: '127.0.0.1',
  port,
  encryption: 'none',
  fromEmail: 'crm@example.test',
  fromName: 'Test CRM',
  bcc: 'archive@example.test',
  signature: 'Regards, Test CRM',
  testTo: 'me@example.test',
  ...extra,
});
const sending = (enabled: boolean) => call('admin', 'POST', '/sending', { enabled });
const saved = () => one<{ host: string; enabled: boolean }>('SELECT host, enabled FROM mail_settings');

before(async () => {
  process.env.WEB_ORIGIN = 'http://localhost:4100';
  process.env.APP_SECRET = 'test-secret-that-is-long-enough-1234567890';
  server = fakeSmtp();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as net.AddressInfo).port;
  await migrate();
  app = await buildApp();
  const hash = await hashPassword(password);
  const role = (await one<{ id: number }>(`INSERT INTO roles (name, permissions) VALUES ('Mailer', '{"email_setup":["edit"]}') RETURNING id`))!.id;
  await query(`INSERT INTO staff (email, first_name, last_name, password_hash, is_admin) VALUES ('admin@example.test', 'A', 'B', $1, true)`, [hash]);
  await query(`INSERT INTO staff (email, first_name, last_name, password_hash, role_id) VALUES ('mailer@example.test', 'M', 'N', $1, $2)`, [hash, role]);
  for (const who of ['admin', 'mailer']) {
    const response = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: `${who}@example.test`, password } });
    cookies[who] = `crm_session=${response.cookies[0].value}`;
  }
});

after(async () => {
  setTransport(null);
  await app.close();
  await pool.end();
  server.close();
});

describe('stored password', () => {
  it('is unreadable without the key and detects tampering', () => {
    const stored = encrypt('app password');
    assert.equal(stored.includes('app password'), false);
    assert.notEqual(stored, encrypt('app password'));
    assert.equal(decrypt(stored), 'app password');
    const parts = stored.split('.');
    parts[2] = Buffer.from('other').toString('base64');
    assert.throws(() => decrypt(parts.join('.')));
  });
});

describe('connecting with a password', () => {
  it('is for administrators only', async () => {
    assert.equal((await call('mailer', 'GET', '/connection')).status, 403);
    assert.equal((await call('mailer', 'POST', '/connect', connection())).status, 403);
    assert.equal((await call('mailer', 'POST', '/test', { to: 'x@example.test' })).status, 403);
    assert.equal((await call('mailer', 'POST', '/oauth/start', {})).status, 403);
  });

  it('saves nothing unless the test message gets through', async () => {
    const failed = await call('admin', 'POST', '/connect', connection({ port: 1 }));
    assert.equal(failed.status, 400);
    assert.match(failed.body.error, /Could not reach the mail server/);
    assert.equal(await saved(), undefined);

    // TLS chosen but the server cannot do it: refuse rather than send in the clear.
    const before = received.length;
    assert.equal((await call('admin', 'POST', '/connect', connection({ encryption: 'tls' }))).status, 400);
    assert.equal(received.length, before);

    assert.equal((await call('admin', 'POST', '/connect', connection())).status, 200);
    assert.deepEqual(await saved(), { host: '127.0.0.1', enabled: true });
    assert.equal(received.at(-1)!.recipients[0], 'me@example.test');
  });

  it('never sends a password unencrypted to another computer, or returns it', async () => {
    const remote = connection({ host: 'smtp.example.test', username: 'crm@example.test', password: 'app password' });
    assert.equal((await call('admin', 'POST', '/connect', remote)).status, 400);
    assert.equal((await call('admin', 'POST', '/connect', connection({ username: 'u', password: 'app password' }))).status, 200);
    const shown = (await call('admin', 'GET', '/connection')).body;
    assert.equal(shown.settings.hasPassword, true);
    assert.equal(/app password|passwordEnc|refreshToken|clientSecret/.test(JSON.stringify(shown)), false);
    // The saved password must not follow a change of server.
    const moved = await call('admin', 'POST', '/connect', connection({ host: 'localhost', username: 'u' }));
    assert.equal(moved.status, 400);
    assert.match(moved.body.error, /Type the password again/);
  });

  it('sends queued mail with the signature and copy, but leaves old held mail alone', async () => {
    await call('admin', 'POST', '/connect', connection());
    await sending(false);
    await queueEmail('staff_reminder', 'held@example.test', { name: 'H', text: 'old', url: '' });
    await sending(true);
    await queueEmail('staff_reminder', 'new@example.test', { name: 'N', text: 'fresh', url: '' });
    const before = received.length;
    assert.equal(await deliverQueued(), 1);
    assert.equal(received.length, before + 1);
    const message = received.at(-1)!;
    assert.deepEqual(message.recipients, ['new@example.test', 'archive@example.test']);
    assert.match(message.data, /From: Test CRM <crm@example\.test>/);
    assert.match(message.data, /Regards, Test CRM/);
    assert.equal(/Bcc:/i.test(message.data), false);
  });
});

describe('signing in with a provider', () => {
  const details = { provider: 'microsoft', clientId: 'client-123', clientSecret: 'client-secret-value', fromEmail: 'office@example.test' };
  const tokenCalls: URLSearchParams[] = [];
  let realFetch: typeof fetch;

  before(() => {
    // Stand in for the provider: its token address and its mail server.
    Object.assign(PROVIDERS.microsoft, { host: '127.0.0.1', port, encryption: 'none' });
    realFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init: { body: URLSearchParams }) => {
      tokenCalls.push(init.body);
      const first = init.body.get('grant_type') === 'authorization_code';
      return new Response(JSON.stringify({ access_token: 'access-1', refresh_token: first ? 'refresh-1' : 'refresh-2', expires_in: 3600 }));
    }) as typeof fetch;
  });
  after(() => {
    globalThis.fetch = realFetch;
  });

  const callback = async (who: string, search: string) =>
    String(
      (await app.inject({ method: 'GET', url: `/api/mail/oauth/callback?${search}`, headers: { cookie: cookies[who] } })).headers.location,
    );

  it('accepts the return only once and only for the person who started', async () => {
    const started = (await call('admin', 'POST', '/oauth/start', details)).body;
    const url = new URL(started.url);
    assert.equal(url.hostname, 'login.microsoftonline.com');
    assert.equal(url.searchParams.get('redirect_uri'), 'http://localhost:4100/api/mail/oauth/callback');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(started.url.includes('client-secret-value'), false);
    const state = url.searchParams.get('state')!;

    assert.match(await callback('mailer', `state=${state}&code=abc`), /error=/);
    assert.match(await callback('admin', 'state=forged&code=abc'), /error=/);
    assert.equal(tokenCalls.length, 0);

    assert.match(await callback('admin', `state=${state}&code=abc`), /connected=office%40example\.test/);
    assert.match(await callback('admin', `state=${state}&code=abc`), /error=/);
    assert.ok(tokenCalls[0].get('code_verifier'));
    assert.match(logins.at(-1)!, /user=office@example\.test[\s\S]*auth=Bearer access-1/);
  });

  it('stores tokens encrypted and keeps the newest refresh token', async () => {
    const row = (await one<{ secret: string; refresh: string; enabled: boolean }>(
      'SELECT client_secret_enc AS secret, refresh_token_enc AS refresh, enabled FROM mail_settings',
    ))!;
    assert.equal(row.enabled, true);
    assert.equal(row.secret.includes('client-secret-value'), false);
    assert.equal(decrypt(row.refresh), 'refresh-2');
    const shown = JSON.stringify((await call('admin', 'GET', '/connection')).body);
    assert.equal(/client-secret-value|refresh-|access-/.test(shown), false);
  });
});
