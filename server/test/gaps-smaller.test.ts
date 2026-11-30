// Project overview, activity filters, knowledge groups, search, and editing announcements,
// goals, posts and surveys.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/lib/crypto.js';
import { migrate, one, pool, query } from '../src/lib/db.js';

let app: Awaited<ReturnType<typeof buildApp>>;
const password = 'test-password-123';
const cookies: Record<string, string> = {};
const people: Record<string, number> = {};

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
const call = async (who: string | null, method: Method, url: string, payload?: object) => {
  const response = await app.inject({ method, url: `/api${url}`, payload, headers: who ? { cookie: cookies[who] } : {} });
  return { status: response.statusCode, body: response.json() };
};

async function addPerson(who: string, permissions: object | null) {
  const role = permissions
    ? (await one<{ id: number }>('INSERT INTO roles (name, permissions) VALUES ($1, $2) RETURNING id', [who, permissions]))!.id
    : null;
  people[who] = (await one<{ id: number }>(
    `INSERT INTO staff (email, first_name, last_name, password_hash, is_admin, role_id) VALUES ($1, $2, 'P', $3, $4, $5) RETURNING id`,
    [`${who}@example.test`, who, await hashPassword(password), who === 'admin', role],
  ))!.id;
  const response = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: `${who}@example.test`, password } });
  cookies[who] = `crm_session=${response.cookies[0].value}`;
}

before(async () => {
  process.env.WEB_ORIGIN = 'http://localhost:4100';
  await migrate();
  app = await buildApp();
  await addPerson('admin', null);
  await addPerson('sam', { projects: ['view_own'], payments: ['view'], knowledge_base: ['view'] });
});

after(async () => {
  await app.close();
  await pool.end();
});

describe('projects, activity and search', () => {
  it('shows a project overview only where permitted', async () => {
    const project = (await call('admin', 'POST', '/projects', { name: 'P', memberIds: [people.sam] })).body.id;
    const task = (await call('admin', 'POST', '/tasks', { title: 'T', projectId: project })).body.id;
    await call('admin', 'POST', `/tasks/${task}/time`, { startedAt: '2030-01-01T09:00:00Z', endedAt: '2030-01-01T11:00:00Z' });
    const mine = (await call('admin', 'GET', `/projects/${project}/overview`)).body;
    assert.equal(mine.time[0].seconds, 7200);
    assert.deepEqual([mine.tickets, mine.invoices, mine.expenses], [[], [], []]);
    assert.deepEqual((await call('sam', 'GET', `/projects/${project}/overview`)).body, { tickets: null, expenses: null, invoices: null, time: null });
  });

  it('filters the activity log', async () => {
    assert.ok((await call('admin', 'GET', '/activity?search=project.created')).body.total >= 1);
    assert.equal((await call('admin', 'GET', `/activity?staff=${people.sam}&search=project`)).body.total, 0);
    assert.equal((await call('admin', 'GET', '/activity?from=2999-01-01')).body.total, 0);
    assert.equal((await call('sam', 'GET', '/activity/staff')).status, 403);
  });

  it('finds items and ticket messages, and never payments of unseen invoices', async () => {
    await call('admin', 'POST', '/finance/items', { name: 'Zebra placement', rate: '1' });
    const department = (await one<{ id: number }>('SELECT id FROM departments LIMIT 1'))!.id;
    await call('admin', 'POST', '/tickets', { subject: 'S', message: 'a zebra crossed', departmentId: department, requesterName: 'R' });
    const titles = (await call('admin', 'GET', '/search?q=zebra')).body.sections.map((s: { title: string }) => s.title);
    assert.ok(titles.includes('Items') && titles.includes('Ticket messages'));
    const theirs = await call('sam', 'GET', '/search?q=zebra');
    assert.equal(theirs.status, 200);
    assert.deepEqual(theirs.body.sections, []);
  });
});

describe('editing', () => {
  it('renames and reorders knowledge groups', async () => {
    await call('admin', 'POST', '/knowledge/groups', { name: 'A' });
    await call('admin', 'POST', '/knowledge/groups', { name: 'B' });
    const [a, b] = (await call('admin', 'GET', '/knowledge')).body.groups;
    assert.equal((await call('sam', 'PATCH', `/knowledge/groups/${a.id}`, { name: 'x' })).status, 403);
    await call('admin', 'PATCH', `/knowledge/groups/${a.id}`, { name: 'Alpha' });
    await call('admin', 'POST', '/knowledge/groups/order', { ids: [b.id, a.id] });
    assert.deepEqual((await call('admin', 'GET', '/knowledge')).body.groups.map((g: { name: string }) => g.name), ['B', 'Alpha']);
  });

  it('edits announcements, goals and posts within permission', async () => {
    const [announcement] = (await call('admin', 'POST', '/extras/announcements', { title: 'Old', showStaff: true, showPortal: false })).body;
    const body = { title: 'New', body: '', showStaff: true, showPortal: false };
    assert.equal((await call('sam', 'PATCH', `/extras/announcements/${announcement.id}`, body)).status, 403);
    assert.equal((await call('admin', 'PATCH', `/extras/announcements/${announcement.id}`, body)).body[0].title, 'New');

    const goal = { title: 'G', kind: 'new_leads', target: '5', startDate: '2030-01-01', endDate: '2030-02-01' };
    await call('admin', 'POST', '/extras/goals', goal);
    const [made] = (await call('admin', 'GET', '/extras/goals')).body;
    assert.equal((await call('admin', 'PUT', `/extras/goals/${made.id}`, { ...goal, title: 'G2' })).status, 200);
    assert.equal((await call('admin', 'GET', '/extras/goals')).body[0].title, 'G2');

    const [post] = (await call('admin', 'POST', '/extras/posts', { body: 'Mine' })).body;
    assert.equal((await call('sam', 'PATCH', `/extras/posts/${post.id}`, { body: 'x' })).status, 404);
    assert.equal((await call('admin', 'PATCH', `/extras/posts/${post.id}`, { body: 'Changed' })).body[0].body, 'Changed');
    await call('admin', 'POST', '/extras/posts', { body: 'Second' });
    assert.equal((await call('admin', 'GET', '/extras/posts?limit=1')).body.length, 1);
  });

  it('edits a survey without breaking its answers', async () => {
    const question = { text: 'Pick', type: 'choice', options: ['a', 'b'], required: false };
    const survey = (await call('admin', 'POST', '/extras/surveys', { title: 'S', questions: [question] })).body.id;
    const read = async () => (await call('admin', 'GET', `/extras/surveys/${survey}`)).body;
    const first = (await read()).results[0].id;
    const { token } = (await one<{ token: string }>('SELECT token FROM surveys WHERE id = $1', [survey]))!;
    assert.equal((await call(null, 'POST', `/public/surveys/${token}`, { answers: { [first]: 'a' } })).status, 201);

    const save = (questions: object[]) => call('admin', 'PUT', `/extras/surveys/${survey}`, { title: 'S2', questions });
    assert.equal((await save([{ ...question, id: first, options: ['b', 'c'] }])).status, 409);
    assert.equal((await save([{ ...question, id: first, type: 'text', options: [] }])).status, 409);
    assert.equal((await save([{ text: 'Other', type: 'text' }])).status, 409);
    assert.equal((await save([{ ...question, id: first, text: 'Pick one', options: ['a', 'b', 'c'] }, { text: 'Why', type: 'text' }])).status, 200);
    const after_ = await read();
    assert.equal(after_.results[0].counts.a, 1);
    assert.equal(after_.results.length, 2);
    assert.equal((await query('SELECT 1 FROM survey_responses WHERE survey_id = $1', [survey])).length, 1);
  });
});
