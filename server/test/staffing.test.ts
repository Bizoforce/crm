import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/lib/crypto.js';
import { toCsv } from '../src/lib/csv.js';
import { migrate, one, pool, query } from '../src/lib/db.js';
import { runJobs } from '../src/modules/jobs.js';

let app: Awaited<ReturnType<typeof buildApp>>;
const password = 'test-password-123';
const cookies: Record<string, string> = {};
const ids: Record<string, number> = {};

const call = async (who: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) => {
  const response = await app.inject({ method, url: `/api${url}`, payload, headers: { cookie: cookies[who] } });
  const json = response.headers['content-type']?.toString().includes('json');
  return { status: response.statusCode, body: json ? response.json() : response.body };
};

async function addPerson(who: string, permissions: object | null) {
  const role = permissions
    ? (await one<{ id: number }>('INSERT INTO roles (name, permissions) VALUES ($1, $2) RETURNING id', [`t-${who}`, permissions]))!.id
    : null;
  ids[who] = (await one<{ id: number }>(
    `INSERT INTO staff (email, first_name, last_name, password_hash, is_admin, role_id) VALUES ($1, $2, 'P', $3, $4, $5) RETURNING id`,
    [`${who}@example.test`, who, await hashPassword(password), who === 'admin', role],
  ))!.id;
  const response = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: `${who}@example.test`, password } });
  cookies[who] = `crm_session=${response.cookies[0].value}`;
}

/** A date this many days from the company's today. */
const day = async (offset: number) => (await one<{ d: string }>('SELECT (company_today() + $1::int)::text AS d', [offset]))!.d;

before(async () => {
  process.env.WEB_ORIGIN = 'http://localhost:4100';
  process.env.APP_SECRET = 'a-test-secret-that-is-long-enough-123';
  await migrate();
  app = await buildApp();
  await addPerson('admin', null);
  await addPerson('emp', {});
  await addPerson('other', {});
  await addPerson('hr', { employees: ['view', 'edit'], reports: ['view'] });
  await addPerson('boss', { reports: ['view'] });
  await addPerson('sales', { opportunities: ['view_own', 'create', 'edit'], customers: ['view'] });
});

after(async () => {
  await app.close();
  await pool.end();
});

describe('attendance', () => {
  it('punches in and out once, and only for oneself', async () => {
    assert.equal((await call('emp', 'POST', '/hr/me/punch', { action: 'out' })).status, 409);
    assert.ok((await call('emp', 'POST', '/hr/me/punch', { action: 'in' })).body.open);
    assert.equal((await call('emp', 'POST', '/hr/me/punch', { action: 'in' })).status, 409);
    assert.equal((await call('emp', 'POST', '/hr/me/punch', { action: 'out' })).body.open, null);
    assert.equal((await call('emp', 'GET', '/hr/me/attendance')).body.length, 1);
    assert.equal((await call('other', 'GET', '/hr/me/attendance')).body.length, 0);
    assert.equal((await call('emp', 'GET', '/hr/attendance')).status, 403);
    assert.equal((await call('hr', 'GET', '/hr/attendance')).body.length, 1);
  });

  it('lets HR correct an entry with a reason, but not their own', async () => {
    const entry = (await call('hr', 'GET', '/hr/attendance')).body[0];
    const times = { punchIn: new Date(Date.now() - 3 * 3_600_000).toISOString(), punchOut: new Date(Date.now() - 3_600_000).toISOString() };
    assert.equal((await call('emp', 'PUT', `/hr/attendance/${entry.id}`, { ...times, note: 'x' })).status, 403);
    assert.equal((await call('hr', 'PUT', `/hr/attendance/${entry.id}`, { ...times, note: '' })).status, 400);
    assert.equal((await call('hr', 'PUT', `/hr/attendance/${entry.id}`, { ...times, note: 'Forgot' })).status, 200);
    assert.equal((await call('hr', 'GET', '/hr/attendance')).body[0].hours, '2.00');
    assert.equal((await call('hr', 'POST', `/hr/employees/${ids.hr}/attendance`, { ...times, note: 'Mine' })).status, 403);
    assert.ok(await one("SELECT 1 FROM activity_log WHERE action = 'attendance.corrected'"));
  });

  it('stops for people it does not apply to', async () => {
    assert.equal((await call('hr', 'PUT', `/hr/employees/${ids.other}`, { tracksAttendance: false })).status, 200);
    assert.equal((await call('other', 'POST', '/hr/me/punch', { action: 'in' })).status, 409);
    assert.ok(!(await call('hr', 'GET', '/hr/attendance/today')).body.some((row: { id: number }) => row.id === ids.other));
    const waiting = (await call('hr', 'GET', '/hr/attendance/today')).body.find((row: { id: number }) => row.id === ids.boss);
    assert.equal(waiting.stillIn, false);
  });
});

describe('employee records', () => {
  it('shows people their own profile only', async () => {
    assert.equal((await call('hr', 'PUT', `/hr/employees/${ids.emp}`, { employeeCode: 'E1', designation: 'Recruiter', joinedOn: '2025-04-01' })).status, 200);
    assert.equal((await call('emp', 'GET', `/hr/employees/${ids.emp}`)).body.designation, 'Recruiter');
    assert.equal((await call('emp', 'GET', `/hr/employees/${ids.other}`)).status, 404);
    assert.equal((await call('emp', 'GET', `/hr/employees/${ids.other}/attachments`)).status, 404);
    assert.equal((await call('emp', 'GET', `/hr/employees/${ids.emp}/attachments`)).status, 200);
    assert.equal((await call('emp', 'PUT', `/hr/employees/${ids.emp}`, { designation: 'Boss' })).status, 403);
  });
});

describe('leave', () => {
  let typeId = 0;
  it('counts working days, refuses overlaps and needs someone else to approve', async () => {
    typeId = (await call('emp', 'GET', '/hr/leave-types')).body[0].id;
    // 2027-03-05 is a Friday; the weekend does not count, and Monday is a holiday.
    assert.equal((await call('hr', 'POST', '/hr/holidays', { day: '2027-03-08', name: 'Holiday' })).status, 201);
    const ask = (from: string, to: string, extra: object = {}) => call('emp', 'POST', '/hr/me/leave', { typeId, from, to, ...extra });
    assert.equal((await ask('2027-03-06', '2027-03-07')).status, 400);
    assert.equal((await ask('2027-12-30', '2028-01-02')).status, 400);
    assert.equal((await ask('2027-03-05', '2027-03-09')).status, 201);
    assert.equal((await ask('2027-03-09', '2027-03-10')).status, 409);
    const [request] = (await call('hr', 'GET', '/hr/leave')).body;
    assert.equal(request.days, '2.0');
    assert.equal((await call('emp', 'POST', `/hr/leave/${request.id}/decide`, { approve: true })).status, 403);
    assert.equal((await call('hr', 'POST', `/hr/leave/${request.id}/decide`, { approve: true })).status, 200);
    assert.equal((await call('hr', 'POST', `/hr/leave/${request.id}/decide`, { approve: false })).status, 409);
    assert.equal((await call('other', 'POST', `/hr/leave/${request.id}/cancel`)).status, 409);
    assert.ok(await one('SELECT 1 FROM notifications WHERE staff_id = $1', [ids.emp]));
  });

  it('keeps HR from approving their own', async () => {
    await call('hr', 'POST', '/hr/me/leave', { typeId, from: '2027-04-06', to: '2027-04-06', halfDay: true });
    const [mine] = (await call('hr', 'GET', '/hr/leave')).body;
    assert.equal(mine.days, '0.5');
    assert.equal((await call('hr', 'POST', `/hr/leave/${mine.id}/decide`, { approve: true })).status, 403);
    assert.equal((await call('admin', 'POST', `/hr/leave/${mine.id}/decide`, { approve: true })).status, 200);
  });
});

describe('resources, deployments and purchase orders', () => {
  it('keeps one placement at a time and orders with their own party', async () => {
    const customerId = (await call('admin', 'POST', '/customers', { company: 'Client Co' })).body.id;
    const otherClient = (await call('admin', 'POST', '/customers', { company: 'Other Co' })).body.id;
    const vendorId = (await call('admin', 'POST', '/resources/vendors', { name: 'Vendor Co' })).body.id;
    assert.equal((await call('admin', 'POST', '/resources/vendors', { name: 'vendor co' })).status, 409);
    const candidateId = (await call('admin', 'POST', '/resources/candidates', { name: 'Asha', skills: ['Java', 'AWS'], vendorId })).body.id;
    assert.equal((await call('admin', 'GET', '/resources/candidates?search=java%20asha')).body.total, 1);
    assert.equal((await call('admin', 'GET', '/resources/candidates?search=python')).body.total, 0);

    const order = { number: 'PO-1', customerId, endDate: await day(20) };
    assert.equal((await call('admin', 'POST', '/resources/purchase-orders', { ...order, vendorId })).status, 400);
    assert.equal((await call('admin', 'POST', '/resources/purchase-orders', { ...order, amount: '10' })).status, 400);
    const poId = (await call('admin', 'POST', '/resources/purchase-orders', order)).body.id;

    const placement = { candidateId, customerId, vendorId, poId, startDate: await day(-10) };
    assert.equal((await call('admin', 'POST', '/resources/deployments', { ...placement, customerId: otherClient })).status, 400);
    assert.equal((await call('admin', 'POST', '/resources/deployments', placement)).status, 201);
    assert.equal((await call('admin', 'POST', '/resources/deployments', { ...placement, startDate: await day(30), poId: null })).status, 409);
    assert.equal((await call('admin', 'GET', '/resources/candidates?status=deployed')).body.items[0].deployedAt, 'Client Co');
    assert.equal((await call('admin', 'GET', '/resources/candidates?status=available')).body.total, 0);
    assert.equal((await call('admin', 'PUT', `/resources/purchase-orders/${poId}`, { ...order, customerId: otherClient })).status, 409);
    assert.equal((await call('admin', 'DELETE', `/customers/${customerId}`)).status, 409);

    const summary = (await call('admin', 'GET', '/dashboard/summary')).body;
    assert.equal(summary.resources.active, 1);
    assert.equal(summary.orders[0].daysLeft, 20);
    // A resource is not an employee.
    assert.ok(!(await call('admin', 'GET', '/hr/employees')).body.some((row: { name: string }) => row.name === 'Asha'));

    assert.equal((await call('emp', 'GET', '/resources/candidates')).status, 403);
    assert.equal((await call('emp', 'GET', '/resources/lookups')).status, 403);
    assert.equal((await call('emp', 'GET', '/dashboard/summary')).body.orders, null);
  });

  it('reminds once per step before a purchase order ends', async () => {
    const told = async () => (await query("SELECT 1 FROM notifications WHERE staff_id = $1 AND text LIKE 'Purchase order PO-1%'", [ids.admin])).length;
    assert.deepEqual(await runJobs(await day(0)), []);
    assert.equal(await told(), 1);
    await runJobs(await day(1));
    assert.equal(await told(), 1);
    await runJobs(await day(6));
    assert.equal(await told(), 2);
  });
});

describe('opportunities and follow-ups', () => {
  it('limits "view own" and lists open reminders', async () => {
    const customerId = (await call('admin', 'POST', '/customers', { company: 'Repeat Co' })).body.id;
    const theirs = (await call('admin', 'POST', '/opportunities', { customerId, title: 'Admin deal' })).body.id;
    const mine = (await call('sales', 'POST', '/opportunities', { customerId, title: 'Two developers', positions: 2 })).body.id;
    assert.equal((await call('sales', 'GET', '/opportunities')).body.total, 1);
    assert.equal((await call('admin', 'GET', '/opportunities')).body.total, 2);
    assert.equal((await call('sales', 'PUT', `/opportunities/${theirs}`, { customerId, title: 'x' })).status, 404);
    const remind = { text: 'Call back', remindAt: '2026-01-05T10:00:00Z' };
    assert.equal((await call('sales', 'POST', '/planner/reminders', { ...remind, opportunityId: theirs })).status, 404);
    assert.equal((await call('sales', 'POST', '/planner/reminders', { ...remind, opportunityId: mine })).status, 201);
    const [followUp] = (await call('sales', 'GET', '/planner/follow-ups')).body;
    assert.equal(followUp.about, 'Two developers');
    assert.equal(followUp.overdue, true);
    assert.equal((await call('sales', 'GET', '/planner/follow-ups?scope=all')).status, 403);
    assert.equal((await call('sales', 'PUT', `/opportunities/${mine}`, { customerId, title: 'Two developers', stage: 'won' })).status, 200);
    assert.equal((await call('sales', 'GET', '/opportunities')).body.total, 0);
  });
});

/** Sends text as an uploaded file. */
const upload = async (who: string, url: string, content: string) => {
  const boundary = 'xx-boundary';
  const payload = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.csv"\r\nContent-Type: text/csv\r\n\r\n${content}\r\n--${boundary}--\r\n`;
  const response = await app.inject({
    method: 'POST',
    url: `/api${url}`,
    payload,
    headers: { cookie: cookies[who], 'content-type': `multipart/form-data; boundary=${boundary}` },
  });
  return { status: response.statusCode, body: response.json() };
};
const staffCount = async () => (await one<{ n: number }>('SELECT count(*)::int AS n FROM staff'))!.n;

describe('importing employees', () => {
  const url = '/hr/employees/import';
  const header = 'email,first name,last name,employee code,joined on,manager email,track attendance';

  it('adds sign-ins with the Employee role and completes existing ones', async () => {
    const file = [header, 'New.One@example.test,Nia,Rao,E10,05/04/2025,lead@example.test,', 'lead@example.test,Lee,Das,E11,2024-01-15,,no', 'emp@example.test,,,,,,'].join('\n');
    const result = await upload('admin', url, file);
    assert.deepEqual(result.body, { added: 2, updated: 1 });
    const row = await one<{ role: string; joined: string; manager: string; code: string }>(
      `SELECT r.name AS role, p.joined_on AS joined, m.email AS manager, p.employee_code AS code FROM staff s
       JOIN roles r ON r.id = s.role_id JOIN employee_profiles p ON p.staff_id = s.id JOIN staff m ON m.id = p.manager_id
       WHERE s.email = 'new.one@example.test'`,
    );
    // 05/04/2025 is read the company's way: day first.
    assert.deepEqual(row, { role: 'Employee', joined: '2025-04-05', manager: 'lead@example.test', code: 'E10' });
    // Empty cells leave what was there.
    assert.equal((await call('hr', 'GET', `/hr/employees/${ids.emp}`)).body.designation, 'Recruiter');
  });

  it('takes all rows or none, and says which row is wrong', async () => {
    const before = await staffCount();
    const good = 'ok@example.test,Ok,Person,,,,';
    for (const [bad, says] of [
      ['not-an-email,A,B,,,,', /Row 3: email/],
      ['x@example.test,,,,,,', /Row 3: a new employee/],
      ['x@example.test,A,B,,31/02/2025,,', /Row 3: joined_on/],
      ['x@example.test,A,B,e10,,,', /Row 3: that employee_code/],
      ['x@example.test,A,B,,,nobody@example.test,', /Row 3: no other employee/],
      ['ok@example.test,A,B,,,,', /twice/],
    ] as const) {
      const result = await upload('admin', url, [header, good, bad].join('\n'));
      assert.equal(result.status, 400, bad);
      assert.match(result.body.error, says);
    }
    assert.match((await upload('admin', url, 'email,salary\na@example.test,1')).body.error, /Unknown column "salary"/);
    assert.equal(await staffCount(), before);
    // HR without the right to create staff may complete records but not add people.
    assert.equal((await upload('hr', url, [header, good].join('\n'))).status, 403);
    assert.equal((await upload('hr', url, [header, 'emp@example.test,,,,,,'].join('\n'))).status, 200);
    assert.equal((await upload('emp', url, [header, good].join('\n'))).status, 403);
  });
});

describe('importing resources', () => {
  const url = '/resources/candidates/import';
  const header = 'name,email,phone,skills,experience_years,availability,payroll,vendor';

  it('adds people and missing vendors, and refuses someone already listed', async () => {
    const file = [header, 'Kiran,kiran@example.test,,"Java; SQL",4.5,Shortlisted,,Fresh Vendor', 'Meera,,98765 43210,React,,not available,company,vendor co'].join('\n');
    const result = await upload('admin', url, file);
    assert.deepEqual(result.body, { added: 2, newVendors: ['Fresh Vendor'] });
    const [kiran] = (await call('admin', 'GET', '/resources/candidates?search=kiran')).body.items;
    assert.deepEqual([kiran.skills, kiran.experienceYears, kiran.status, kiran.vendor], [['Java', 'SQL'], 4.5, 'shortlisted', 'Fresh Vendor']);
    for (const again of ['Kiran Two,KIRAN@example.test,,,,,,', 'meera,,9876543210,,,,,']) {
      const refused = await upload('admin', url, [header, 'Zed,,,,,,,Ghost Vendor', again].join('\n'));
      assert.match(refused.body.error, /Row 3: .*already listed/);
    }
    // Nothing from a refused file stays, the new vendor included.
    assert.equal((await one<{ n: number }>("SELECT count(*)::int AS n FROM vendors WHERE name = 'Ghost Vendor'"))!.n, 0);
    assert.match((await upload('admin', url, [header, 'A,,,,lots,,,'].join('\n'))).body.error, /experience_years/);
    assert.equal((await upload('emp', url, file)).status, 403);
  });
});

describe('salary slips', () => {
  const month = '2026-03';
  const pay = { currencyId: 0, earnings: [{ name: 'Basic', amount: '30000' }, { name: 'HRA', amount: '12000.50' }], deductions: [{ name: 'PF', amount: '1800' }], pan: 'ABCDE1234F', bankAccount: '123456789012' };
  let slipId = 0;

  it('keeps pay to those allowed, and nobody sets their own', async () => {
    pay.currencyId = (await one<{ id: number }>('SELECT id FROM currencies ORDER BY id LIMIT 1'))!.id;
    await addPerson('payroll', { salaries: ['view', 'edit'] });
    // HR with every employee permission still sees no salaries.
    for (const who of ['hr', 'emp']) {
      assert.equal((await call(who, 'GET', '/salaries/employees')).status, 403, who);
      assert.equal((await call(who, 'PUT', `/salaries/employees/${ids.emp}`, pay)).status, 403, who);
      assert.equal((await call(who, 'GET', `/salaries/slips?month=${month}`)).status, 403, who);
    }
    assert.equal((await call('payroll', 'PUT', `/salaries/employees/${ids.payroll}`, pay)).status, 403);
    assert.equal((await call('payroll', 'PUT', `/salaries/employees/${ids.emp}`, { ...pay, deductions: [{ name: 'X', amount: '99999' }] })).status, 400);
    assert.equal((await call('payroll', 'PUT', `/salaries/employees/${ids.emp}`, pay)).status, 200);
    const stored = (await one<{ s: string }>('SELECT private_enc AS s FROM salary_structures'))!.s;
    assert.ok(stored && !stored.includes('ABCDE1234F') && !stored.includes('123456789012'));
    assert.equal((await call('payroll', 'GET', `/salaries/employees/${ids.emp}`)).body.structure.pan, 'ABCDE1234F');
  });

  it('adds up exactly, and shows a slip to its owner only once published', async () => {
    assert.equal((await call('payroll', 'POST', '/salaries/slips/generate', { month: '2099-01' })).status, 400);
    assert.equal((await call('payroll', 'POST', '/salaries/slips/generate', { month })).body.made, 1);
    assert.equal((await call('payroll', 'POST', '/salaries/slips/generate', { month })).body.made, 0);
    const [slip] = (await call('payroll', 'GET', `/salaries/slips?month=${month}`)).body;
    slipId = slip.id;
    assert.deepEqual([slip.gross, slip.totalDeductions, slip.net, slip.status], ['42000.50', '1800.00', '40200.50', 'draft']);
    assert.equal((await call('emp', 'GET', '/salaries/me')).body.length, 0);
    assert.equal((await call('emp', 'GET', `/salaries/slips/${slipId}/pdf`)).status, 404);

    const change = { earnings: pay.earnings, deductions: [{ name: 'PF', amount: '1800' }, { name: 'Unpaid leave', amount: '0.50' }], lopDays: 1, note: 'March' };
    assert.equal((await call('payroll', 'PUT', `/salaries/slips/${slipId}`, change)).status, 200);
    assert.equal((await call('payroll', 'POST', '/salaries/slips/publish', { month })).body.published, 1);
    assert.equal((await call('emp', 'GET', '/salaries/me')).body[0].net, '40200.00');
    const pdf = await call('emp', 'GET', `/salaries/slips/${slipId}/pdf`);
    assert.equal(pdf.status, 200);
    assert.ok(String(pdf.body).startsWith('%PDF'));
    for (const who of ['other', 'hr']) assert.equal((await call(who, 'GET', `/salaries/slips/${slipId}/pdf`)).status, 404, who);
  });

  it('is not changed or removed while published', async () => {
    assert.equal((await call('payroll', 'DELETE', `/salaries/slips/${slipId}`)).status, 409);
    assert.equal((await call('emp', 'POST', `/salaries/slips/${slipId}/withdraw`)).status, 403);
    assert.equal((await call('payroll', 'POST', `/salaries/slips/${slipId}/withdraw`)).status, 200);
    assert.equal((await call('emp', 'GET', '/salaries/me')).body.length, 0);
    assert.equal((await call('payroll', 'DELETE', `/salaries/slips/${slipId}`)).status, 200);
    assert.ok(!(await query("SELECT detail FROM activity_log WHERE action LIKE 'salary%'")).some((row) => /30000|40200/.test(row.detail)));
  });

  it('reports pay only with the salary permission', async () => {
    const url = '/reports/salary-register?from=2026-01-01&to=2026-12-31';
    assert.equal((await call('boss', 'GET', url)).status, 403);
    assert.equal((await call('admin', 'GET', url)).status, 200);
  });
});

describe('after the security review', () => {
  it('does not let staff editing become a way into someone else’s account or a second approver', async () => {
    await addPerson('keeper', { staff: ['view', 'create', 'edit'], roles: ['view', 'create', 'edit'], employees: ['view', 'edit'] });
    const patch = (body: object) => call('keeper', 'PATCH', `/staff/${ids.other}`, body);
    assert.equal((await patch({ password: 'another-password-1' })).status, 403);
    assert.equal((await patch({ email: 'mine@example.test' })).status, 403);
    assert.equal((await patch({ email: 'other@example.test', firstName: 'Other' })).status, 200);
    assert.equal((await call('keeper', 'POST', '/roles', { name: 'Second me', permissions: { employees: ['view', 'edit'] } })).status, 403);
    const hrRole = (await one<{ id: number }>("SELECT id FROM roles WHERE name = 't-hr'"))!.id;
    assert.equal((await patch({ roleId: hrRole })).status, 403);
    assert.equal((await call('admin', 'PATCH', `/staff/${ids.other}`, { password: 'another-password-1' })).status, 200);
  });

  it('keeps HR from changing what concerns themselves', async () => {
    assert.equal((await call('hr', 'PUT', `/hr/employees/${ids.hr}`, { tracksAttendance: false })).status, 403);
    assert.equal((await call('hr', 'PUT', `/hr/employees/${ids.hr}`, { phone: '1', tracksAttendance: true })).status, 200);
    const leave = (await one<{ id: number }>(
      `INSERT INTO leave_requests (staff_id, type_id, from_date, to_date, days, status)
       VALUES ($1, (SELECT min(id) FROM leave_types), '2026-01-05', '2026-01-05', 1, 'approved') RETURNING id`,
      [ids.hr],
    ))!.id;
    assert.equal((await call('hr', 'POST', `/hr/leave/${leave}/cancel`)).status, 409);
    assert.equal((await call('admin', 'POST', `/hr/leave/${leave}/cancel`)).status, 200);
  });

  it('refuses overlapping entries and counts a night shift as present', async () => {
    const at = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
    const add = (punchIn: string, punchOut: string | null) =>
      call('hr', 'POST', `/hr/employees/${ids.boss}/attendance`, { punchIn, punchOut, note: 'x' });
    const start = at(50);
    assert.equal((await add(start, at(45))).status, 201);
    assert.equal((await add(start, at(45))).status, 409);
    assert.equal((await add(at(47), at(44))).status, 409);
    assert.equal((await add(at(2), at(-5))).status, 400);
    assert.equal((await add(at(8), null)).status, 201);
    assert.equal((await add(at(1), null)).status, 409);
    // The day column may be yesterday by now; they are still in.
    await query("UPDATE attendance SET day = company_today() - 1 WHERE staff_id = $1 AND punch_out IS NULL", [ids.boss]);
    const row = (await call('hr', 'GET', '/hr/attendance/today')).body.find((item: { id: number }) => item.id === ids.boss);
    assert.equal(row.stillIn, true);
    assert.equal((await call('hr', 'GET', `/hr/attendance?staff=${ids.boss}`)).body.every((item: { staffId: number }) => item.staffId === ids.boss), true);
  });

  it('answers odd input plainly and refuses oversized files', async () => {
    assert.equal((await call('hr', 'GET', '/hr/attendance?month=0000-01')).status, 400);
    assert.equal((await call('admin', 'POST', '/resources/vendors', { name: 'a\u0000b' })).status, 400);
    assert.match((await upload('admin', '/resources/candidates/import', `name${','.repeat(200)}\nA`)).body.error, /too many columns/);
    assert.match((await upload('admin', '/resources/candidates/import', 'name,name\nA,B')).body.error, /same name/);
    assert.equal(toCsv(['a', 'b'], [{ a: '-500.00', b: '-1+2' }]), "a,b\r\n-500.00,'-1+2");
  });

  it('catches up a reminder for an order that ended while nothing was running', async () => {
    const customerId = (await call('admin', 'POST', '/customers', { company: 'Late Co' })).body.id;
    await call('admin', 'POST', '/resources/purchase-orders', { number: 'PO-LATE', customerId, endDate: await day(-3), ownerId: ids.emp });
    await runJobs(await day(0));
    const told = await query("SELECT staff_id AS id FROM notifications WHERE text LIKE 'Purchase order PO-LATE%ended%'");
    // The owner may not see purchase orders, so only the administrator is told.
    assert.deepEqual(told.map((row) => row.id), [ids.admin]);
  });
});

describe('correction requests', () => {
  const at = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
  const waiting = async () => (await call('hr', 'GET', '/hr/corrections')).body;

  it('counts nothing until someone else approves it', async () => {
    const ask = { punchIn: at(200), punchOut: at(192), reason: 'Forgot' };
    assert.equal((await call('emp', 'POST', '/hr/me/corrections', { ...ask, punchOut: at(-5) })).status, 400);
    assert.equal((await call('emp', 'POST', '/hr/me/corrections', { ...ask, punchIn: at(2000), punchOut: at(1999) })).status, 400);
    assert.equal((await call('emp', 'POST', '/hr/me/corrections', ask)).status, 201);
    assert.equal((await call('emp', 'POST', '/hr/me/corrections', ask)).status, 409);
    const count = async () => (await query('SELECT 1 FROM attendance WHERE staff_id = $1', [ids.emp])).length;
    const before = await count();
    const [request] = await waiting();
    assert.equal((await call('emp', 'GET', '/hr/corrections')).status, 403);
    assert.equal((await call('emp', 'POST', `/hr/corrections/${request.id}/decide`, { approve: true })).status, 403);
    assert.equal((await call('hr', 'POST', `/hr/corrections/${request.id}/decide`, { approve: true })).status, 200);
    assert.equal(await count(), before + 1);
    assert.equal((await call('hr', 'POST', `/hr/corrections/${request.id}/decide`, { approve: true })).status, 409);
    assert.equal((await call('emp', 'GET', '/hr/me/corrections')).body[0].status, 'approved');
  });

  it('changes only own entries, keeps a refused one waiting and never self-approves', async () => {
    const [mine] = await query('SELECT id FROM attendance WHERE staff_id = $1 ORDER BY punch_in LIMIT 1', [ids.emp]);
    const change = { entryId: mine.id, punchIn: at(199), punchOut: at(193), reason: 'Wrong time' };
    assert.equal((await call('other', 'POST', '/hr/me/corrections', change)).status === 201, false);
    assert.equal((await call('boss', 'POST', '/hr/me/corrections', change)).status, 404);
    assert.equal((await call('emp', 'POST', '/hr/me/corrections', change)).status, 201);
    const [request] = await waiting();
    assert.equal((await call('hr', 'POST', `/hr/corrections/${request.id}/decide`, { approve: false, note: 'No' })).status, 200);
    assert.equal((await call('emp', 'GET', '/hr/me/corrections')).body[0].status, 'rejected');

    assert.equal((await call('hr', 'POST', '/hr/me/corrections', { punchIn: at(300), punchOut: at(295), reason: 'Mine' })).status, 201);
    const [own] = await waiting();
    assert.equal((await call('hr', 'POST', `/hr/corrections/${own.id}/decide`, { approve: true })).status, 403);
    // An approval that would overlap is refused, and the request stays as it was.
    await call('admin', 'POST', `/hr/employees/${ids.hr}/attendance`, { punchIn: at(299), punchOut: at(297), note: 'x' });
    assert.equal((await call('admin', 'POST', `/hr/corrections/${own.id}/decide`, { approve: true })).status, 409);
    assert.equal((await waiting()).length, 1);
    assert.equal((await call('hr', 'POST', `/hr/me/corrections/${own.id}/cancel`)).status, 200);
  });
});

describe('leave calendar', () => {
  it('shows others only to those with the Employees permission', async () => {
    const own = (await call('emp', 'GET', '/hr/calendar?month=2027-03')).body;
    assert.equal(own.everyone, false);
    assert.deepEqual(own.weeklyOff, [0, 6]);
    assert.ok(own.holidays.some((item: { day: string }) => item.day === '2027-03-08'));
    assert.ok(own.leave.length > 0 && own.leave.every((item: { staffId: number }) => item.staffId === ids.emp));
    assert.equal((await call('boss', 'GET', '/hr/calendar?month=2027-03')).body.leave.length, 0);
    assert.ok((await call('hr', 'GET', '/hr/calendar?month=2027-03')).body.leave.some((item: { staffId: number }) => item.staffId === ids.emp));
  });
});

describe('reports about people', () => {
  it('need more than access to reports, and all run', async () => {
    const range = '?from=2026-01-01&to=2027-12-31';
    assert.equal((await call('boss', 'GET', `/reports/attendance-summary${range}`)).status, 403);
    assert.ok(!(await call('boss', 'GET', '/reports')).body.some((report: { key: string }) => report.key === 'leave'));
    for (const key of ['attendance-summary', 'attendance-register', 'leave', 'deployments', 'po-expiry']) {
      assert.equal((await call('admin', 'GET', `/reports/${key}${range}`)).status, 200, key);
    }
    for (const term of ['Asha', 'Vendor', 'PO-1', 'deal']) assert.equal((await call('admin', 'GET', `/search?q=${term}`)).status, 200, term);
  });
});
