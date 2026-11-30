import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { configProblems } from '../src/lib/config.js';
import { migrate, pool } from '../src/lib/db.js';

const good = {
  NODE_ENV: 'production',
  WEB_ORIGIN: 'https://crm.example.test',
  APP_SECRET: 'x'.repeat(40),
  DATABASE_URL: 'postgresql://u:p@h/d',
  UPLOAD_DIR: '/data/uploads',
};

describe('production settings', () => {
  it('accepts a complete set and leaves development alone', () => {
    assert.deepEqual(configProblems(good), []);
    assert.deepEqual(configProblems({}), []);
  });

  it('refuses plain http, a short secret and missing storage', () => {
    assert.equal(configProblems({ ...good, WEB_ORIGIN: 'http://crm.example.test' }).length, 1);
    assert.equal(configProblems({ ...good, WEB_ORIGIN: 'https://crm.example.test/' }).length, 1);
    assert.equal(configProblems({ ...good, APP_SECRET: 'short' }).length, 1);
    assert.equal(configProblems({ NODE_ENV: 'production' }).length, 4);
  });
});

describe('health and visitor addresses', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  before(async () => {
    process.env.WEB_ORIGIN = 'http://localhost:4100';
    process.env.TRUST_PROXY = 'uniquelocal';
    await migrate();
    app = await buildApp();
    app.get('/test/ip', async (request) => ({ ip: request.ip }));
  });
  after(async () => {
    await app.close();
    await pool.end();
  });

  it('answers without sign-in', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/health' });
    assert.deepEqual(response.json(), { ok: true });
  });

  it('believes a private-network proxy about the visitor, but not an outside caller', async () => {
    const ask = async (remoteAddress: string) =>
      (await app.inject({ method: 'GET', url: '/test/ip', remoteAddress, headers: { 'x-forwarded-for': '203.0.113.7' } })).json().ip;
    assert.equal(await ask('172.18.0.5'), '203.0.113.7');
    assert.equal(await ask('198.51.100.9'), '198.51.100.9');
  });
});
