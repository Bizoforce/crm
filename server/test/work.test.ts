import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/lib/crypto.js';
import { migrate, one, pool, query } from '../src/lib/db.js';

let app: Awaited<ReturnType<typeof buildApp>>;
const password = 'test-password-123';
const cookies: Record<string, string> = {};
const ids: Record<string, number> = {};

async function call(who: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) {
  const response = await app.inject({ method, url: `/api${url}`, payload, headers: { cookie: cookies[who] } });
  return { status: response.statusCode, body: response.json() };
}

async function addPerson(who: string, permissions: object | null) {
  const role = permissions
    ? (await one<{ id: number }>('INSERT INTO roles (name, permissions) VALUES ($1, $2) RETURNING id', [who, permissions]))!.id
    : null;
  ids[who] = (await one<{ id: number }>(
    `INSERT INTO staff (email, first_name, last_name, password_hash, is_admin, role_id) VALUES ($1, $2, 'Person', $3, $4, $5) RETURNING id`,
    [`${who}@example.test`, who, await hashPassword(password), who === 'admin', role],
  ))!.id;
  const response = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: `${who}@example.test`, password } });
  cookies[who] = `crm_session=${response.cookies[0].value}`;
}

before(async () => {
  process.env.WEB_ORIGIN = 'http://localhost:4100';
  await migrate();
  app = await buildApp();
  const own = ['view_own', 'create', 'edit', 'delete'];
  await addPerson('admin', null);
  await addPerson('lead', { projects: own, tasks: own });
  await addPerson('worker', { tasks: ['view_own'] });
  await addPerson('outsider', { projects: own, tasks: own });
});

after(async () => {
  await app.close();
  await pool.end();
});

describe('projects and tasks', () => {
  it('hides them from people who are not involved', async () => {
    ids.project = (await call('lead', 'POST', '/projects', { name: 'Website', startDate: '2026-01-10', deadline: '2026-02-10' })).body.id;
    ids.task = (await call('lead', 'POST', '/tasks', { title: 'Design', projectId: ids.project, assigneeIds: [ids.worker] })).body.id;
    for (const url of [`/projects/${ids.project}`, `/tasks/${ids.task}`]) {
      assert.equal((await call('outsider', 'GET', url)).status, 404);
      assert.equal((await call('outsider', 'PATCH', url, {})).status, 404);
      assert.equal((await call('outsider', 'DELETE', url)).status, 404);
    }
    assert.equal((await call('outsider', 'GET', '/tasks?status=all')).body.total, 0);
    assert.equal((await call('outsider', 'POST', '/tasks', { title: 'Sneak', projectId: ids.project })).status, 400);
    assert.equal((await call('worker', 'GET', '/tasks')).body.total, 1);
    assert.equal((await call('worker', 'GET', '/projects')).status, 403);
  });

  it('keeps dates as the day that was typed', async () => {
    const project = (await call('lead', 'GET', `/projects/${ids.project}`)).body;
    assert.equal(project.startDate, '2026-01-10');
    assert.equal(project.deadline, '2026-02-10');
    assert.equal((await call('lead', 'PATCH', `/projects/${ids.project}`, { deadline: '2026-01-01' })).status, 400);
  });

  it('lets an assignee report progress but not rewrite the task', async () => {
    const url = `/tasks/${ids.task}`;
    assert.equal((await call('worker', 'PATCH', url, { status: 'in_progress' })).status, 200);
    assert.equal((await call('worker', 'PATCH', url, { title: 'Mine now' })).status, 403);
    assert.equal((await call('worker', 'PATCH', url, { status: 'complete', assigneeIds: [] })).status, 403);
    assert.equal((await call('worker', 'DELETE', url)).status, 403);
    const checked = (await call('worker', 'POST', `${url}/checklist`, { text: 'Sketch' })).body;
    assert.equal((await call('worker', 'PATCH', `${url}/checklist/${checked.checklist[0].id}`, { done: true })).body.checklistDone, 1);
  });

  it('only accepts a milestone from the same project, and drops it on move', async () => {
    const other = (await call('lead', 'POST', '/projects', { name: 'Other' })).body.id;
    const milestone = (await call('lead', 'POST', `/projects/${other}/milestones`, { name: 'M1' })).body.milestones[0].id;
    assert.equal((await call('lead', 'PATCH', `/tasks/${ids.task}`, { milestoneId: milestone })).status, 400);
    const own = (await call('lead', 'POST', `/projects/${ids.project}/milestones`, { name: 'Launch' })).body.milestones[0].id;
    assert.equal((await call('lead', 'PATCH', `/tasks/${ids.task}`, { milestoneId: own })).body.milestoneId, own);
    assert.equal((await call('lead', 'PATCH', `/tasks/${ids.task}`, { projectId: other })).body.milestoneId, null);
    await call('lead', 'PATCH', `/tasks/${ids.task}`, { projectId: ids.project });
  });
});

describe('time tracking', () => {
  it('runs one timer per person and stops it when the task is completed', async () => {
    const second = (await call('lead', 'POST', '/tasks', { title: 'Build', assigneeIds: [ids.worker] })).body.id;
    await call('worker', 'POST', `/tasks/${ids.task}/timer/start`);
    await call('worker', 'POST', `/tasks/${second}/timer/start`);
    const running = () => query('SELECT task_id FROM time_entries WHERE staff_id = $1 AND ended_at IS NULL', [ids.worker]);
    assert.deepEqual(await running(), [{ task_id: second }]);
    await call('worker', 'PATCH', `/tasks/${second}`, { status: 'complete' });
    assert.deepEqual(await running(), []);
    assert.equal((await call('worker', 'POST', `/tasks/${second}/timer/start`)).status, 409);
  });

  it('rejects impossible manual entries', async () => {
    const url = `/tasks/${ids.task}/time`;
    const entry = (startedAt: string, endedAt: string) => call('worker', 'POST', url, { startedAt, endedAt });
    assert.equal((await entry('2026-01-02T10:00:00Z', '2026-01-02T09:00:00Z')).status, 400);
    assert.equal((await entry('2026-01-02T10:00:00Z', '2026-01-04T10:00:00Z')).status, 400);
    assert.equal((await entry('2026-01-02T10:00:00Z', '2026-01-02T11:30:00Z')).status, 200);
    assert.ok((await call('lead', 'GET', `/projects/${ids.project}`)).body.seconds >= 5400);
  });
});

describe('private planner items', () => {
  it('keeps to-dos, reminders and private events to their owner', async () => {
    const todo = (await call('lead', 'POST', '/planner/todos', { text: 'Secret' })).body[0].id;
    assert.equal((await call('outsider', 'GET', '/planner/todos')).body.length, 0);
    assert.equal((await call('outsider', 'PATCH', `/planner/todos/${todo}`, { done: true })).status, 404);

    const reminder = (await call('lead', 'POST', '/planner/reminders', { text: 'Call', remindAt: '2020-01-01T00:00:00Z' })).body.id;
    assert.equal((await call('outsider', 'POST', `/planner/reminders/${reminder}/dismiss`)).status, 404);
    assert.equal((await call('lead', 'GET', '/planner/reminders')).body[0].due, true);
    assert.equal((await call('outsider', 'POST', '/planner/reminders', { text: 'x', remindAt: '2030-01-01T00:00:00Z', taskId: ids.task })).status, 400);

    await call('lead', 'POST', '/planner/events', { title: 'Private', from: '2026-01-15', to: '2026-01-15' });
    await call('lead', 'POST', '/planner/events', { title: 'Holiday', from: '2026-01-26', to: '2026-01-26', isPublic: true });
    const seen = (await call('outsider', 'GET', '/planner/calendar?from=2026-01-01&to=2026-02-28')).body;
    assert.deepEqual(seen.events.map((e: { title: string }) => e.title), ['Holiday']);
    assert.equal(seen.projects.length, 0);
    const mine = (await call('lead', 'GET', '/planner/calendar?from=2026-02-01&to=2026-02-28')).body;
    assert.equal(mine.projects[0].date, '2026-02-10');
  });
});

describe('comments and discussions', () => {
  it('only lets the author remove them, and only through their own record', async () => {
    const task = `/tasks/${ids.task}`;
    const comment = (await call('lead', 'POST', `${task}/comments`, { body: 'Draft ready' })).body.comments[0].id;
    assert.equal((await call('worker', 'DELETE', `${task}/comments/${comment}`)).status, 404);
    assert.equal((await call('outsider', 'POST', `${task}/comments`, { body: 'x' })).status, 404);

    const project = `/projects/${ids.project}`;
    const discussion = (await call('lead', 'POST', `${project}/discussions`, { subject: 'Scope' })).body.discussions[0].id;
    const reply = await call('lead', 'POST', `${project}/discussions/${discussion}/comments`, { body: 'Agreed' });
    assert.equal(reply.body.discussions[0].comments[0].body, 'Agreed');
    assert.equal((await call('outsider', 'POST', `${project}/discussions/${discussion}/comments`, { body: 'x' })).status, 404);
    const own = (await call('outsider', 'POST', '/projects', { name: 'Elsewhere' })).body.id;
    assert.equal((await call('outsider', 'DELETE', `/projects/${own}/discussions/${discussion}`)).status, 404);
  });
});

