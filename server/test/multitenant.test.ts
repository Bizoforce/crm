// Two companies on one installation, and nothing of one reaching the other. Each company gets a real
// database of its own, made here and dropped again at the end.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { one, platformPool, pool, query } from '../src/lib/db.js';
import { companyRole, companyUrl } from '../src/lib/dbaccess.js';
import { assertNotLocked, recordFailure } from '../src/lib/guard.js';
import { mailConnected, queueEmail, setTransport } from '../src/lib/mail.js';
import { isInside, mailTarget } from '../src/lib/netguard.js';
import { adoptDatabase, deleteTenant, findTenant, forEachTenant, legalDocuments, migratePlatform, setLegalDocument, setStatus } from '../src/lib/platform.js';
import { setServiceHttp } from '../src/lib/integrations.js';
import { inTenant, slugFromHost, webOrigin, type Tenant } from '../src/lib/tenant.js';
import { uploadDir } from '../src/modules/files.js';
import { setPlatformMail } from '../src/lib/platform-mail.js';

const prefix = `crm_testt_${Date.now()}_`;
process.env.MULTI_TENANT = 'yes';
process.env.TENANT_DB_PREFIX = prefix;
process.env.WEB_ORIGIN = 'http://crm.example:4100';
process.env.APP_SECRET = 'a-test-secret-that-is-long-enough-123';
process.env.UPLOAD_DIR = `uploads-test/mt-${Date.now()}`;

let app: Awaited<ReturnType<typeof buildApp>>;
const password = 'test-password-123';
const mails: { to: string; body: string }[] = [];
const cookies: Record<string, string> = {};

const host = (slug: string | null) => (slug ? `${slug}.crm.example:4100` : 'crm.example:4100');
const call = async (slug: string | null, method: 'GET' | 'POST' | 'PUT', url: string, payload?: object, extra: Record<string, string> = {}) => {
  const response = await app.inject({
    method,
    url: `/api${url}`,
    payload,
    headers: { host: host(slug), ...(slug && cookies[slug] ? { cookie: cookies[slug] } : {}), ...extra },
  });
  const json = response.headers['content-type']?.toString().includes('json');
  return { status: response.statusCode, body: json ? response.json() : response.body, response };
};

const accepted = async () => (await legalDocuments())!.version;
const register = async (slug: string, company: string, email: string) => {
  mails.length = 0;
  const asked = await call(null, 'POST', '/platform/signup', { company, slug, firstName: 'Own', lastName: 'Er', email, accept: await accepted() });
  assert.equal(asked.status, 202, JSON.stringify(asked.body));
  const token = mails[0].body.match(/#([A-Za-z0-9_-]{43})/)![1];
  assert.deepEqual((await call(null, 'POST', '/platform/pending', { token })).body, { company, email, address: `http://${slug}.crm.example:4100` });
  assert.equal((await call(null, 'POST', '/platform/confirm', { token, password: 'short' })).status, 400);
  const confirmed = await call(null, 'POST', '/platform/confirm', { token, password });
  assert.equal(confirmed.status, 201, JSON.stringify(confirmed.body));
  assert.equal(confirmed.body.url, `http://${slug}.crm.example:4100/login`);
  assert.equal((await call(null, 'POST', '/platform/confirm', { token, password })).status, 400, 'a link works once');
  const login = await call(slug, 'POST', '/auth/login', { email, password });
  assert.equal(login.status, 200);
  cookies[slug] = `crm_session=${login.response.cookies[0].value}`;
};

before(async () => {
  await migratePlatform();
  app = await buildApp();
  setPlatformMail(async (to, _subject, body) => void mails.push({ to, body }));
  // Stand-in wording: enough to be taken for real texts by the length check.
  await setLegalDocument('terms', 'Test terms. '.repeat(30));
  await setLegalDocument('privacy', 'Test privacy notice. '.repeat(30));
  await register('alpha', 'Alpha Staffing', 'owner@alpha.test');
  await register('bravo', 'Bravo Staffing', 'owner@bravo.test');
});

after(async () => {
  setPlatformMail(null);
  await app.close();
  // Only the databases this run made, recognised by its own prefix.
  const { rows } = await platformPool.query<{ datname: string }>('SELECT datname FROM pg_database WHERE datname LIKE $1', [`${prefix}%`]);
  await pool.end();
  const cleaner = new (await import('pg')).default.Client({ connectionString: process.env.DATABASE_URL });
  await cleaner.connect();
  for (const { datname } of rows) await cleaner.query(`DROP DATABASE ${datname} WITH (FORCE)`);
  // And only the database users made for them.
  const roles = await cleaner.query<{ rolname: string }>('SELECT rolname FROM pg_roles WHERE rolname LIKE $1', [`${prefix}%_user`]);
  for (const { rolname } of roles.rows) await cleaner.query(`DROP ROLE ${rolname}`);
  await cleaner.end();
});

describe('choosing the company', () => {
  it('reads it from the address', () => {
    assert.equal(slugFromHost('alpha.crm.example:4100'), 'alpha');
    assert.equal(slugFromHost('crm.example'), null);
    assert.equal(slugFromHost('alpha.evil.test'), undefined);
    assert.equal(slugFromHost('a.b.crm.example'), undefined);
  });

  it('serves no company data at the platform address or an unknown one', async () => {
    assert.equal((await call(null, 'GET', '/customers')).status, 404);
    assert.equal((await call('nobody', 'GET', '/customers')).status, 404);
    assert.equal((await call(null, 'GET', '/auth/me')).status, 401);
    assert.deepEqual((await call(null, 'GET', '/platform/where')).body, { multi: true, company: null, captcha: '', signupOpen: true });
    assert.equal((await call('alpha', 'GET', '/platform/where')).body.company, 'Alpha Staffing');
    assert.equal((await call('alpha', 'POST', '/platform/signup', {})).status, 404);
    await assert.rejects(async () => query('SELECT 1'), /No company is selected/);
  });

  it('refuses reserved and taken addresses', async () => {
    const ask = (slug: string) => call(null, 'GET', `/platform/address/${slug}`);
    for (const slug of ['admin', 'alpha', 'a', '9lives']) assert.equal((await ask(slug)).body.available, false, slug);
    assert.equal((await ask('charlie')).body.available, true);
  });
});

describe('keeping companies apart', () => {
  it('keeps records, sessions and origins to their own company', async () => {
    const made = await call('alpha', 'POST', '/customers', { company: 'Secret Client' }, { origin: 'http://alpha.crm.example:4100' });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal((await call('alpha', 'GET', '/customers')).body.total, 1);
    assert.equal((await call('bravo', 'GET', '/customers')).body.total, 0);
    // Alpha's cookie means nothing at bravo's address.
    const stolen = await app.inject({ method: 'GET', url: '/api/customers', headers: { host: host('bravo'), cookie: cookies.alpha } });
    assert.equal(stolen.statusCode, 401);
    // Another company's page may not send requests here, though it is a sibling address.
    assert.equal((await call('alpha', 'POST', '/customers', { company: 'x' }, { origin: 'http://bravo.crm.example:4100' })).status, 403);
    assert.equal((await call('bravo', 'POST', '/auth/login', { email: 'owner@alpha.test', password })).status, 401);
    assert.equal((await call('alpha', 'GET', '/auth/me')).body.company.companyName, 'Alpha Staffing');
  });

  it('keeps uploaded files in separate folders', async () => {
    const boundary = 'xx';
    const upload = await app.inject({
      method: 'POST',
      url: '/api/files',
      headers: { host: host('alpha'), cookie: cookies.alpha, 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\nContent-Type: text/plain\r\n\r\nalpha only\r\n--${boundary}--\r\n`,
    });
    assert.equal(upload.statusCode, 201, upload.body);
    const id = upload.json().id;
    assert.equal((await call('alpha', 'GET', `/files/${id}/download`)).body, 'alpha only');
    assert.equal((await call('bravo', 'GET', `/files/${id}/download`)).status, 404);
    const [alpha, bravo] = [(await findTenant('alpha'))!, (await findTenant('bravo'))!];
    assert.notEqual(inTenant(alpha, uploadDir), inTenant(bravo, uploadDir));
    assert.match(inTenant(alpha, uploadDir), /tenants[\\/]alpha$/);
  });

  it('keeps mailboxes, links, lockouts and scheduled work apart', async () => {
    const [alpha, bravo] = [(await findTenant('alpha'))!, (await findTenant('bravo'))!];
    const sent: string[] = [];
    inTenant(alpha, () => setTransport(async (message) => void sent.push(message.to)));
    assert.equal(inTenant(alpha, mailConnected), true);
    assert.equal(inTenant(bravo, mailConnected), false);
    assert.equal(inTenant(bravo, webOrigin), 'http://bravo.crm.example:4100');
    await inTenant(bravo, () => queueEmail('staff_reminder', 'x@bravo.test', { name: 'x', text: 'y', url: 'z' }));
    assert.equal(await inTenant(bravo, async () => (await one<{ status: string }>('SELECT status FROM email_queue'))!.status), 'held');
    inTenant(alpha, () => setTransport(null));

    inTenant(alpha, () => {
      for (let i = 0; i < 12; i += 1) recordFailure('same@person.test');
    });
    assert.throws(() => inTenant(alpha, () => assertNotLocked('same@person.test')));
    inTenant(bravo, () => assertNotLocked('same@person.test'));

    const seen: string[] = [];
    await forEachTenant(
      async (tenant: Tenant) => void seen.push(`${tenant.slug}:${(await one<{ n: number }>('SELECT count(*)::int AS n FROM customers'))!.n}`),
      (message) => assert.fail(message),
    );
    assert.deepEqual(seen.sort(), ['alpha:1', 'bravo:0']);
  });

  it('refuses mail servers inside the network', async () => {
    for (const address of ['127.0.0.1', '10.1.2.3', '192.168.1.1', '169.254.169.254', '::1', '::ffff:127.0.0.1', 'fd00::1']) {
      assert.equal(isInside(address), true, address);
    }
    assert.equal(isInside('93.184.216.34'), false);
    await assert.rejects(mailTarget('localhost', 587), /public internet/);
    await assert.rejects(mailTarget('127.0.0.1', 587), /public internet/);
    await assert.rejects(mailTarget('93.184.216.34', 5432), /mail port/);
    assert.equal((await mailTarget('93.184.216.34', 587)).host, '93.184.216.34');
  });

  it('can switch a company off without touching the others', async () => {
    await setStatus('bravo', 'suspended');
    assert.equal((await call('bravo', 'GET', '/auth/me')).status, 403);
    assert.equal((await call('alpha', 'GET', '/auth/me')).status, 200);
    assert.equal((await call(null, 'GET', '/platform/tls-check?domain=bravo.crm.example')).status, 404);
    assert.equal((await call(null, 'GET', '/platform/tls-check?domain=alpha.crm.example')).status, 200);
    await setStatus('bravo', 'active');
    // Switching off signed everybody out.
    assert.equal((await call('bravo', 'GET', '/auth/me')).status, 401);
    const again = await call('bravo', 'POST', '/auth/login', { email: 'owner@bravo.test', password });
    cookies.bravo = `crm_session=${again.response.cookies[0].value}`;
  });
});

describe('after the security review', () => {
  it('counts limits for a company however its address is written', async () => {
    const left = async (written: string) => {
      const response = await app.inject({ method: 'GET', url: '/api/platform/where', headers: { host: written } });
      return Number(response.headers['x-ratelimit-remaining']);
    };
    const first = await left('alpha.crm.example:4100');
    assert.equal(await left('ALPHA.crm.example:1'), first - 1);
    assert.equal(await left('alpha.crm.example:2'), first - 2);
    // A made-up address reaches nothing, not even sign-up.
    const stray = await app.inject({ method: 'POST', url: '/api/platform/signup', headers: { host: 'anything.else.test' }, payload: {} });
    assert.equal(stray.statusCode, 404);
    // The proxy's own question still works under its internal name.
    const asked = await app.inject({ method: 'GET', url: '/api/platform/tls-check?domain=alpha.crm.example', headers: { host: 'api:4101' } });
    assert.equal(asked.statusCode, 200);
  });

  it('sends one inbox at most two links, however the address is written', async () => {
    mails.length = 0;
    const accept = await accepted();
    const ask = (email: string, slug: string) => call(null, 'POST', '/platform/signup', { company: 'Many Co', slug, firstName: 'A', lastName: 'B', email, accept });
    const answers = await Promise.all(['v.ictim@gmail.com', 'victim@gmail.com', 'victim+1@gmail.com', 'vic.tim+2@gmail.com'].map((email, i) => ask(email, `many-${i}x`)));
    assert.ok(answers.every((answer) => answer.status === 202 || answer.status === 429));
    assert.ok(mails.length <= 2, String(mails.length));
    assert.equal((await call(null, 'GET', '/platform/address/xn--abc')).body.available, false);
  });

  it('keeps the company when a request body arrives slowly over a real connection', async () => {
    await app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = app.server.address() as { port: number };
    const { request } = await import('node:http');
    const body = JSON.stringify({ company: 'Slow Body Client', address: 'x'.repeat(900) });
    const status = await new Promise<number>((resolve, reject) => {
      const sending = request(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/api/customers',
          headers: { host: host('alpha'), cookie: cookies.alpha, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
        },
        (response) => {
          let said = '';
          response.on('data', (part) => (said += part));
          response.on('end', () => {
            if (response.statusCode !== 201) console.log('slow body answered:', said);
            resolve(response.statusCode!);
          });
        },
      );
      sending.on('error', reject);
      sending.write(body.slice(0, 10));
      setTimeout(() => sending.write(body.slice(10, 500)), 100);
      setTimeout(() => sending.end(body.slice(500)), 200);
    });
    assert.equal(status, 201);
    assert.equal((await call('bravo', 'GET', '/customers')).body.total, 0);
  });

  it('does not wait for ever for one company', async () => {
    const seen: string[] = [];
    const reports: string[] = [];
    await forEachTenant(
      async (tenant) => {
        if (tenant.slug === 'alpha') await new Promise((resolve) => setTimeout(resolve, 1500));
        seen.push(tenant.slug);
      },
      (message) => reports.push(message),
      { kind: 'testing', limit: 200 },
    );
    assert.ok(seen.includes('bravo'));
    assert.match(reports.join(), /alpha: still testing/);
    await new Promise((resolve) => setTimeout(resolve, 1500));
  });

  it('signs people out when a company is switched off', async () => {
    await setStatus('bravo', 'suspended');
    await setStatus('bravo', 'active');
    assert.equal((await call('bravo', 'GET', '/auth/me')).status, 401);
  });
});

describe('database users', () => {
  const connect = async (url: string) => {
    const client = new (await import('pg')).default.Client({ connectionString: url });
    await client.connect();
    return client;
  };
  const at = (database: string, as = database) => {
    const url = new URL(companyUrl(as));
    url.pathname = `/${database}`;
    return url.toString();
  };

  it('gives each company a user with no powers beyond its own database', async () => {
    const [alpha, bravo] = [(await findTenant('alpha'))!, (await findTenant('bravo'))!];
    const who = await inTenant(alpha, () =>
      one<{ name: string; super: boolean; createdb: boolean; createrole: boolean }>(
        'SELECT current_user AS name, rolsuper AS super, rolcreatedb AS createdb, rolcreaterole AS createrole FROM pg_roles WHERE rolname = current_user',
      ),
    );
    assert.deepEqual(who, { name: companyRole(alpha.database), super: false, createdb: false, createrole: false });
    // What an injected statement could try.
    for (const sql of ["COPY (SELECT 1) TO PROGRAM 'id'", "SELECT pg_read_file('/etc/passwd')", 'CREATE DATABASE mine', `DROP DATABASE ${bravo.database}`]) {
      await assert.rejects(inTenant(alpha, () => query(sql)), /permission|must be/i, sql);
    }
    await assert.rejects(connect(at(bravo.database, alpha.database)), /permission denied/i);
    const platform = new URL(process.env.DATABASE_URL!).pathname.slice(1);
    await assert.rejects(connect(at(platform, alpha.database)), /permission denied/i);
    // Its own database it may change, as migrations need.
    await inTenant(alpha, () => query('CREATE TABLE scratch (n int); DROP TABLE scratch'));
  });

  it('takes over a database made before there were companies', async () => {
    const database = `${prefix}old`;
    await platformPool.query(`CREATE DATABASE ${database}`);
    const url = new URL(process.env.DATABASE_URL!);
    url.pathname = `/${database}`;
    const admin = await connect(url.toString());
    // As an installation of one company would have left it: everything owned by the main account.
    await admin.query('CREATE TABLE schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const folder = new globalThis.URL('../migrations/', import.meta.url);
    for (const file of (await readdir(folder)).filter((name) => name.endsWith('.sql')).sort()) {
      await admin.query(await readFile(new globalThis.URL(file, folder), 'utf8'));
      await admin.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
    }
    await admin.query("INSERT INTO customers (company) VALUES ('Kept')");
    await adoptDatabase('oldco', database, 'Old Co');
    const old = (await findTenant('oldco'))!;
    await inTenant(old, async () => {
      assert.equal((await one<{ company: string }>('SELECT company FROM customers'))!.company, 'Kept');
      await query("INSERT INTO customers (company) VALUES ('Added')");
      await query('ALTER TABLE customers ADD COLUMN scratch int; ALTER TABLE customers DROP COLUMN scratch');
      await query('SELECT company_today()');
    });
    // Nothing in it is left belonging to another account.
    const { rows } = await admin.query(
      `SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND relkind IN ('r', 'S', 'v') AND relowner <> $1::regrole`,
      [companyRole(database)],
    );
    assert.deepEqual(rows, []);
    await admin.end();
  });
});

describe('terms, CAPTCHA and removing a company', () => {
  // Each sign-up here comes from its own address, so that the hourly limit does not decide.
  let visitor = 0;
  const signup = async (extra: object) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/platform/signup',
      headers: { host: host(null) },
      remoteAddress: `198.51.100.${++visitor}`,
      payload: { company: 'Terms Co', slug: 'termsco', firstName: 'T', lastName: 'C', email: `t${visitor}@example.test`, ...extra },
    });
    return { status: response.statusCode, body: response.json() };
  };

  it('needs the current terms to be accepted, and records which', async () => {
    const shown = (await call(null, 'GET', '/platform/legal')).body;
    assert.match(shown.terms, /Test terms/);
    assert.equal((await signup({})).status, 400);
    assert.equal((await signup({ accept: 'an-older-version' })).status, 400);
    await assert.rejects(setLegalDocument('terms', 'too short'), /too short/);
    const alpha = await one_platform('alpha');
    assert.equal(alpha.terms_version, shown.version);
    assert.ok(alpha.terms_accepted_at);
    // New wording is a new version; what was accepted before is kept.
    await setLegalDocument('terms', 'Newer test terms. '.repeat(20));
    assert.notEqual((await legalDocuments())!.version, shown.version);
    assert.equal((await signup({ accept: shown.version })).status, 400);
    const kept = await platformPool.query('SELECT terms FROM platform_document_versions WHERE version = $1', [shown.version]);
    assert.match(kept.rows[0].terms, /Test terms/);
    assert.equal((await call('alpha', 'GET', '/platform/legal')).status, 404);
  });

  it('refuses sign-up without a solved CAPTCHA', async () => {
    process.env.PLATFORM_CAPTCHA_SECRET = 'a-test-captcha-secret';
    process.env.PLATFORM_CAPTCHA_SITE_KEY = 'a-test-site-key';
    const asked: string[] = [];
    setServiceHttp((async (_url: string, init: RequestInit) => {
      const answer = (init.body as URLSearchParams).get('response')!;
      asked.push(answer);
      return new Response(JSON.stringify({ success: answer === 'solved' }));
    }) as typeof fetch);
    try {
      assert.equal((await call(null, 'GET', '/platform/where')).body.captcha, 'a-test-site-key');
      const accept = await accepted();
      assert.equal((await signup({ accept })).status, 400);
      assert.equal((await signup({ accept, captcha: 'wrong' })).status, 400);
      mails.length = 0;
      assert.equal((await signup({ accept, captcha: 'solved' })).status, 202);
      assert.equal(mails.length, 1);
      assert.deepEqual(asked, ['', 'wrong', 'solved']);
    } finally {
      delete process.env.PLATFORM_CAPTCHA_SECRET;
      delete process.env.PLATFORM_CAPTCHA_SITE_KEY;
      setServiceHttp((async () => new Response('{}')) as typeof fetch);
    }
  });

  it('removes only a switched-off company, and nothing of the others', async () => {
    const [bravo, alpha, old] = [(await findTenant('bravo'))!, (await findTenant('alpha'))!, (await findTenant('oldco'))!];
    const folder = (tenant: typeof bravo) => inTenant(tenant, uploadDir);
    const { mkdir } = await import('node:fs/promises');
    await mkdir(folder(bravo), { recursive: true });
    await writeFile(path.join(folder(bravo), 'bravo-file'), 'b');
    await assert.rejects(deleteTenant('bravo'), /Switch bravo off first/);
    await assert.rejects(deleteTenant('nobody'), /No company/);
    await setStatus('bravo', 'suspended');
    await deleteTenant('bravo');
    const gone = async (sql: string, value: string) => (await platformPool.query(sql, [value])).rowCount === 0;
    assert.ok(await gone('SELECT 1 FROM pg_database WHERE datname = $1', bravo.database));
    assert.ok(await gone('SELECT 1 FROM pg_roles WHERE rolname = $1', companyRole(bravo.database)));
    assert.ok(await gone('SELECT 1 FROM tenants WHERE slug = $1', 'bravo'));
    assert.ok(!existsSync(folder(bravo)));
    assert.equal((await call('bravo', 'GET', '/auth/me')).status, 404);
    assert.equal((await call('alpha', 'GET', '/auth/me')).status, 200);
    assert.ok(existsSync(folder(alpha)));

    // The company that was here first shares the base folder with everyone: only its files go.
    const base = folder(old);
    await writeFile(path.join(base, 'old-file'), 'o');
    await setStatus('oldco', 'suspended');
    await deleteTenant('oldco');
    assert.ok(!existsSync(path.join(base, 'old-file')));
    assert.ok(existsSync(folder(alpha)), 'other companies keep their folders');
  });
});

async function one_platform(slug: string) {
  return (await platformPool.query('SELECT terms_version, terms_accepted_at FROM tenants WHERE slug = $1', [slug])).rows[0];
}
