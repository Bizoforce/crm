// Internal employees: profile, documents, attendance and leave. Everyone signed in works with their
// own; "employees" view and edit open up everybody's. Placed resources are not staff and never appear.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { companyProfile, companyToday } from '../lib/company.js';
import { hashPassword, randomToken } from '../lib/crypto.js';
import { one, pool, query, transaction } from '../lib/db.js';
import { withSeats } from '../lib/limits.js';
import { allow, HttpError, logActivity, requireActor, signedIn } from '../lib/http.js';
import { importRows, readDate, rowError } from '../lib/import.js';
import { notify } from '../lib/notify.js';
import { can, type Actor } from '../lib/permissions.js';
import { id, insertRow, paramId, queryId, staffName, text, updateRow } from '../lib/records.js';
import { fileRoutesFor } from './attachments.js';
import { uploadLinkRoutes } from './upload-links.js';
import { assertCanAssignRole } from './staff.js';

/** A punch in older than this can no longer be closed by punching out: someone forgot. */
const OPEN_HOURS = 20;
const OPEN = `punch_out IS NULL AND punch_in > now() - interval '${OPEN_HOURS} hours'`;
const HOURS = `round(COALESCE(EXTRACT(EPOCH FROM a.punch_out - a.punch_in), 0) / 3600.0, 2)::text`;
export const TRACKED = 'COALESCE(p.tracks_attendance, true)';

const date = z.iso.date();
const optionalDate = z.union([date, z.literal('')]).transform((value) => value || null);

const PROFILE = {
  employeeCode: 'employee_code',
  phone: 'phone',
  designation: 'designation',
  department: 'department',
  joinedOn: 'joined_on',
  leftOn: 'left_on',
  bornOn: 'born_on',
  address: 'address',
  emergencyContact: 'emergency_contact',
  managerId: 'manager_id',
  tracksAttendance: 'tracks_attendance',
};
const profileSchema = z
  .strictObject({
    employeeCode: text(40),
    phone: text(50),
    designation: text(100),
    department: text(100),
    joinedOn: optionalDate,
    leftOn: optionalDate,
    bornOn: optionalDate,
    address: text(1000),
    emergencyContact: text(300),
    managerId: id.nullable(),
    tracksAttendance: z.boolean(),
  })
  .partial();

// File column to profile field.
const IMPORT_PROFILE = {
  employee_code: 'employeeCode',
  designation: 'designation',
  department: 'department',
  joined_on: 'joinedOn',
  date_of_birth: 'bornOn',
  phone: 'phone',
  address: 'address',
  emergency_contact: 'emergencyContact',
} as const;
export const EMPLOYEE_COLUMNS = ['email', 'first_name', 'last_name', ...Object.keys(IMPORT_PROFILE), 'manager_email', 'track_attendance'];

/**
 * Adds or completes employees from a file, all rows or none. A new email address becomes a sign-in
 * with the Employee role and a password nobody knows; an existing one only has its details filled
 * in, and empty cells leave what is there.
 */
async function importEmployees(request: FastifyRequest) {
  const actor = requireActor(request);
  const rows = await importRows(request, EMPLOYEE_COLUMNS, ['email']);
  const { dateFormat } = await companyProfile();
  const staff = await query<{ id: number; email: string; isAdmin: boolean }>('SELECT id, lower(email) AS email, is_admin AS "isAdmin" FROM staff');
  const byEmail = new Map(staff.map((person) => [person.email, person.id]));
  const role = await one<{ id: number }>(`SELECT id FROM roles WHERE name = 'Employee'`);
  // One hash of a password that is thrown away: each person sets their own afterwards.
  const unusable = await hashPassword(randomToken());

  const listed = new Set<string>();
  const people = rows.map((row, index) => {
    const parsedEmail = z.email().safeParse(row.email?.toLowerCase());
    if (!parsedEmail.success) throw rowError(index, 'email is missing or not valid');
    const email = parsedEmail.data;
    if (listed.has(email)) throw rowError(index, `${email} is in the file twice`);
    listed.add(email);

    const profile: Record<string, unknown> = {};
    for (const [column, key] of Object.entries(IMPORT_PROFILE)) {
      const raw = row[column] ?? '';
      if (raw === '') continue;
      if (key === 'joinedOn' || key === 'bornOn') {
        const value = readDate(raw, dateFormat);
        if (!value) throw rowError(index, `${column} "${raw}" is not a date. Use ${dateFormat} or YYYY-MM-DD`);
        profile[key] = value;
      } else profile[key] = raw;
    }
    const tracks = (row.track_attendance ?? '').toLowerCase();
    if (!['', 'yes', 'no'].includes(tracks)) throw rowError(index, 'track_attendance is yes, no or empty');
    if (tracks) profile.tracksAttendance = tracks === 'yes';
    const checked = profileSchema.safeParse(profile);
    if (!checked.success) {
      const field = String(checked.error.issues[0].path[0]);
      throw rowError(index, `${Object.entries(IMPORT_PROFILE).find(([, key]) => key === field)?.[0] ?? field} is too long or not valid`);
    }

    const existing = byEmail.get(email);
    if (existing === actor.id && !actor.isAdmin && OWN_LOCKED.some((key) => profile[key] !== undefined)) {
      throw rowError(index, 'someone else has to change your own joined_on or track_attendance');
    }
    const firstName = (row.first_name ?? '').trim();
    const lastName = (row.last_name ?? '').trim();
    if (!existing && (!firstName || !lastName || firstName.length > 100 || lastName.length > 100)) {
      throw rowError(index, 'a new employee needs first_name and last_name');
    }
    return { index, email, existing, firstName, lastName, profile: checked.data, manager: (row.manager_email ?? '').toLowerCase() };
  });

  const added = people.filter((person) => !person.existing).length;
  if (added > 0) {
    if (!can(actor, 'staff', 'create')) throw new HttpError(403, 'Adding new people also needs permission to create staff');
    await assertCanAssignRole(actor, role?.id);
  }

  await withSeats(added, () => transaction(async (client) => {
    for (const person of people) {
      let staffId = person.existing;
      if (!staffId) {
        const made = await client.query<{ id: number }>(
          'INSERT INTO staff (email, first_name, last_name, password_hash, role_id) VALUES ($1, $2, $3, $4, $5) RETURNING id',
          [person.email, person.firstName, person.lastName, unusable, role?.id ?? null],
        );
        staffId = made.rows[0].id;
        byEmail.set(person.email, staffId);
      }
      await client.query('INSERT INTO employee_profiles (staff_id) VALUES ($1) ON CONFLICT DO NOTHING', [staffId]);
      const entries = Object.entries(person.profile).filter(([, value]) => value !== undefined);
      if (entries.length === 0) continue;
      const sets = entries.map(([key], index) => `${PROFILE[key as keyof typeof PROFILE]} = $${index + 2}`);
      await client
        .query(`UPDATE employee_profiles SET ${sets.join(', ')} WHERE staff_id = $1`, [staffId, ...entries.map(([, value]) => value)])
        .catch((error: { code?: string }) => {
          throw error.code === '23505' ? rowError(person.index, 'that employee_code belongs to someone else') : error;
        });
    }
    // Managers last, so that one listed further down the file is already there.
    for (const person of people.filter((item) => item.manager)) {
      const managerId = byEmail.get(person.manager);
      const staffId = byEmail.get(person.email)!;
      if (!managerId || managerId === staffId) throw rowError(person.index, `no other employee has the manager_email ${person.manager}`);
      await client.query('UPDATE employee_profiles SET manager_id = $2 WHERE staff_id = $1', [staffId, managerId]);
    }
  }));

  const updated = people.length - added;
  await logActivity(actor.id, 'employee.imported', `${added} added, ${updated} updated`);
  return { added, updated };
}

const employeeSelect = `SELECT s.id, ${staffName('s')} AS name, s.email, s.active, COALESCE(p.employee_code, '') AS "employeeCode",
  COALESCE(p.phone, '') AS phone, COALESCE(p.designation, '') AS designation, COALESCE(p.department, '') AS department,
  p.joined_on AS "joinedOn", p.left_on AS "leftOn", p.born_on AS "bornOn", COALESCE(p.address, '') AS address,
  COALESCE(p.emergency_contact, '') AS "emergencyContact", p.manager_id AS "managerId", ${staffName('m')} AS manager,
  ${TRACKED} AS "tracksAttendance"
  FROM staff s LEFT JOIN employee_profiles p ON p.staff_id = s.id LEFT JOIN staff m ON m.id = p.manager_id`;

async function findEmployee(staffId: number) {
  const row = await one(`${employeeSelect} WHERE s.id = $1`, [staffId]);
  if (!row) throw new HttpError(404, 'Employee not found');
  return row;
}

/** Their own record, or anyone's with the permission. Others look missing. */
async function employeeFor(request: FastifyRequest, action: 'view' | 'edit') {
  const actor = requireActor(request);
  const staffId = paramId(request);
  if (!(action === 'view' && staffId === actor.id) && !can(actor, 'employees', action)) throw new HttpError(404, 'Employee not found');
  await findEmployee(staffId);
  return { actor, recordId: staffId };
}

const attendanceSelect = `SELECT a.id, a.staff_id AS "staffId", ${staffName('s')} AS name, a.day, a.punch_in AS "punchIn", a.punch_out AS "punchOut",
  ${HOURS} AS hours, a.punch_out IS NULL AND a.punch_in <= now() - interval '${OPEN_HOURS} hours' AS missing, a.note,
  a.edited_by IS NOT NULL AS corrected FROM attendance a JOIN staff s ON s.id = a.staff_id`;

const monthSchema = z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Choose a month').optional() });

async function monthOf(request: FastifyRequest) {
  const { month } = monthSchema.parse(request.query);
  return `${month ?? (await companyToday()).slice(0, 7)}-01`;
}

const monthRows = (staffId: number | null, first: string) =>
  query(
    `${attendanceSelect} WHERE ($1::int IS NULL OR a.staff_id = $1) AND a.day >= $2::date AND a.day < $2::date + interval '1 month'
     ORDER BY a.day DESC, a.punch_in DESC LIMIT 20000`,
    [staffId, first],
  );

async function myToday(staffId: number) {
  const profile = await one<{ tracks: boolean }>(
    `SELECT ${TRACKED} AS tracks FROM staff s LEFT JOIN employee_profiles p ON p.staff_id = s.id WHERE s.id = $1`,
    [staffId],
  );
  const open = await one(`${attendanceSelect} WHERE a.staff_id = $1 AND a.${OPEN.replace(' AND ', ' AND a.')} ORDER BY a.punch_in DESC LIMIT 1`, [staffId]);
  const entries = await query(`${attendanceSelect} WHERE a.staff_id = $1 AND a.day = company_today() ORDER BY a.punch_in`, [staffId]);
  return { tracks: profile!.tracks, open: open ?? null, entries };
}

/** Working days from one date to another: weekly days off and holidays are not counted. */
async function workingDays(from: string, to: string) {
  const row = await one<{ days: number }>(
    `SELECT count(*)::int AS days FROM generate_series($1::date, $2::date, interval '1 day') d
     WHERE NOT (extract(dow FROM d)::int::text = ANY(string_to_array(COALESCE((SELECT value FROM settings WHERE key = 'weeklyOffDays'), '0,6'), ',')))
       AND d::date NOT IN (SELECT day FROM holidays)`,
    [from, to],
  );
  return row!.days;
}

const leaveSelect = `SELECT r.id, r.staff_id AS "staffId", ${staffName('s')} AS name, r.type_id AS "typeId", t.name AS type,
  r.from_date AS "from", r.to_date AS "to", r.days::text AS days, r.reason, r.status, r.decision_note AS "decisionNote",
  ${staffName('d')} AS "decidedBy", r.created_at AS "createdAt"
  FROM leave_requests r JOIN staff s ON s.id = r.staff_id JOIN leave_types t ON t.id = r.type_id LEFT JOIN staff d ON d.id = r.decided_by`;

const balances = (staffId: number, year: string) =>
  query(
    `SELECT t.id, t.name, t.days_per_year::text AS allowed,
       COALESCE(sum(r.days) FILTER (WHERE r.status = 'approved'), 0)::text AS taken,
       COALESCE(sum(r.days) FILTER (WHERE r.status = 'pending'), 0)::text AS pending,
       (t.days_per_year - COALESCE(sum(r.days) FILTER (WHERE r.status = 'approved'), 0))::text AS remaining
     FROM leave_types t LEFT JOIN leave_requests r ON r.type_id = t.id AND r.staff_id = $1 AND extract(year FROM r.from_date) = $2::int
     WHERE t.active GROUP BY t.id ORDER BY t.id`,
    [staffId, year],
  );

const approvers = async () =>
  (
    await query<{ id: number }>(
      `SELECT s.id FROM staff s LEFT JOIN roles r ON r.id = s.role_id
       WHERE s.active AND (s.is_admin OR COALESCE(s.permissions, r.permissions) -> 'employees' ? 'edit')`,
    )
  ).map((row) => row.id);

/** Fields that change whether someone counts as present, or is paid, in a month. */
const OWN_LOCKED = ['tracksAttendance', 'joinedOn', 'leftOn'] as const;

/**
 * Saves one hand-made attendance entry, refusing one that overlaps another or leaves two open.
 * The lock is the one punching uses, so the two cannot slip past each other.
 */
async function saveEntry(
  staffId: number,
  entryId: number,
  data: z.infer<typeof entrySchema>,
  editor: number,
  /** Run in the same transaction, so that it and the entry are saved together or not at all. */
  also?: (client: pg.PoolClient) => Promise<void>,
) {
  checkTimes(data.punchIn, data.punchOut);
  await transaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(727302, $1)', [staffId]);
    await also?.(client);
    const clash = await client.query(
      `SELECT 1 FROM attendance WHERE staff_id = $1 AND id <> $2 AND (
         punch_in = $3::timestamptz
         -- Someone still punched in occupies everything after their punch in. Minutes are compared,
         -- as the screens hold no seconds.
         OR (punch_in < COALESCE($4::timestamptz, $3::timestamptz)
             AND COALESCE(date_trunc('minute', punch_out), CASE WHEN ${OPEN} THEN 'infinity' ELSE punch_in END) > $3::timestamptz)
         OR ($4::timestamptz IS NULL AND ${OPEN}))`,
      [staffId, entryId, data.punchIn, data.punchOut],
    );
    if (clash.rowCount) throw new HttpError(409, 'That overlaps another entry, or leaves two entries open');
    const values = [data.punchIn, data.punchOut, data.note, editor];
    if (entryId) {
      await client.query(
        'UPDATE attendance SET day = company_date($2), punch_in = $2, punch_out = $3, note = $4, edited_by = $5 WHERE id = $1',
        [entryId, ...values],
      );
    } else {
      await client.query(
        'INSERT INTO attendance (staff_id, day, punch_in, punch_out, note, edited_by) VALUES ($1, company_date($2), $2, $3, $4, $5)',
        [staffId, ...values],
      );
    }
  });
}

/** Nobody but an administrator decides or corrects their own records. */
function notOwn(actor: Actor, staffId: number) {
  if (staffId === actor.id && !actor.isAdmin) throw new HttpError(403, 'Someone else has to do this for your own record');
}

const entrySchema = z.strictObject({ punchIn: z.iso.datetime(), punchOut: z.iso.datetime().nullable(), note: text(500).min(1, 'Say why') });

function checkTimes(punchIn: string, punchOut: string | null) {
  if (Date.parse(punchIn) > Date.now() + 60_000) throw new HttpError(400, 'The punch in is in the future');
  if (punchOut && Date.parse(punchOut) > Date.now() + 60_000) throw new HttpError(400, 'The punch out is in the future');
  if (!punchOut) return;
  const hours = (Date.parse(punchOut) - Date.parse(punchIn)) / 3_600_000;
  if (hours <= 0) throw new HttpError(400, 'The punch out is not after the punch in');
  if (hours > 24) throw new HttpError(400, 'One entry cannot be longer than 24 hours');
}

/** How far back an employee may ask for a correction. */
const CORRECTION_DAYS = 62;

const requestSelect = `SELECT r.id, r.staff_id AS "staffId", ${staffName('s')} AS name, r.entry_id AS "entryId", r.punch_in AS "punchIn",
  r.punch_out AS "punchOut", a.punch_in AS "wasIn", a.punch_out AS "wasOut", r.reason, r.status, r.decision_note AS "decisionNote",
  ${staffName('d')} AS "decidedBy", r.created_at AS "createdAt"
  FROM attendance_requests r JOIN staff s ON s.id = r.staff_id LEFT JOIN attendance a ON a.id = r.entry_id LEFT JOIN staff d ON d.id = r.decided_by`;

const typeSchema = z.strictObject({ name: text(60).min(1), daysPerYear: z.number().min(0).max(366).nullable(), active: z.boolean().default(true) });

export async function hrRoutes(app: FastifyInstance) {
  app.addHook('preHandler', signedIn);
  const view = { preHandler: allow('employees', 'view') };
  const edit = { preHandler: allow('employees', 'edit') };

  // ---- Profiles and documents ----

  app.get('/employees', view, () => query(`${employeeSelect} ORDER BY s.active DESC, lower(s.first_name), lower(s.last_name)`));

  app.post('/employees/import', edit, importEmployees);

  app.get('/employees/:id', async (request) => findEmployee((await employeeFor(request, 'view')).recordId));

  app.put('/employees/:id', edit, async (request) => {
    const { actor, recordId } = await employeeFor(request, 'edit');
    const data = profileSchema.parse(request.body);
    if (recordId === actor.id && !actor.isAdmin) {
      const current = (await findEmployee(recordId)) as Record<string, unknown>;
      if (OWN_LOCKED.some((key) => data[key] !== undefined && data[key] !== current[key])) {
        throw new HttpError(403, 'Someone else has to change your own joining date, leaving date or attendance tracking');
      }
    }
    await transaction(async (client) => {
      await client.query('INSERT INTO employee_profiles (staff_id) VALUES ($1) ON CONFLICT DO NOTHING', [recordId]);
      const entries = Object.entries(data).filter(([, value]) => value !== undefined);
      if (entries.length === 0) return;
      const sets = entries.map(([key], index) => `${PROFILE[key as keyof typeof PROFILE]} = $${index + 2}`);
      await client.query(`UPDATE employee_profiles SET ${sets.join(', ')} WHERE staff_id = $1`, [recordId, ...entries.map(([, value]) => value)]);
    });
    await logActivity(actor.id, 'employee.updated', `staff #${recordId}`);
    return findEmployee(recordId);
  });

  // The employee reads their own documents; only HR adds or removes them.
  fileRoutesFor(app, '/employees/:id', 'employees', (request) => employeeFor(request, request.method === 'GET' ? 'view' : 'edit'));
  // A link on which the employee adds documents without signing in.
  uploadLinkRoutes(app, '/employees/:id', 'employees', (request) => employeeFor(request, 'edit'));

  // ---- Attendance ----

  app.get('/me/today', (request) => myToday(requireActor(request).id));

  app.get('/me/attendance', async (request) => monthRows(requireActor(request).id, await monthOf(request)));

  app.post('/me/punch', async (request) => {
    const actor = requireActor(request);
    const { action } = z.strictObject({ action: z.enum(['in', 'out']) }).parse(request.body);
    if (!(await myToday(actor.id)).tracks) throw new HttpError(409, 'Attendance is not tracked for your account');
    await transaction(async (client) => {
      // Two clicks at once must not open two entries.
      await client.query('SELECT pg_advisory_xact_lock(727302, $1)', [actor.id]);
      const open = (await client.query(`SELECT id FROM attendance WHERE staff_id = $1 AND ${OPEN} ORDER BY punch_in DESC LIMIT 1`, [actor.id])).rows[0];
      if (action === 'in') {
        if (open) throw new HttpError(409, 'You are already punched in');
        await client.query('INSERT INTO attendance (staff_id, day, punch_in) VALUES ($1, company_today(), now())', [actor.id]);
      } else {
        if (!open) throw new HttpError(409, 'You are not punched in. If you forgot to punch out, ask HR to correct it');
        await client.query('UPDATE attendance SET punch_out = clock_timestamp() WHERE id = $1', [open.id]);
      }
    });
    return myToday(actor.id);
  });

  /** Everyone's entries in a month, and where each person is today. */
  app.get('/attendance', view, async (request) => {
    const { staff } = z.object({ staff: queryId.optional() }).parse(request.query);
    return monthRows(staff ?? null, await monthOf(request));
  });

  app.get('/attendance/today', view, () =>
    query(
      `SELECT s.id, ${staffName('s')} AS name, min(a.punch_in) AS "firstIn", max(a.punch_out) AS "lastOut",
         COALESCE(bool_or(a.id IS NOT NULL AND a.punch_out IS NULL), false) AS "stillIn",
         EXISTS (SELECT 1 FROM leave_requests l WHERE l.staff_id = s.id AND l.status = 'approved' AND company_today() BETWEEN l.from_date AND l.to_date) AS "onLeave"
       FROM staff s LEFT JOIN employee_profiles p ON p.staff_id = s.id
       LEFT JOIN attendance a ON a.staff_id = s.id AND (a.day = company_today() OR (a.punch_out IS NULL AND a.punch_in > now() - interval '${OPEN_HOURS} hours'))
       WHERE s.active AND ${TRACKED} GROUP BY s.id ORDER BY lower(s.first_name), lower(s.last_name)`,
    ),
  );

  app.post('/employees/:id/attendance', edit, async (request, reply) => {
    const { actor, recordId } = await employeeFor(request, 'edit');
    notOwn(actor, recordId);
    const data = entrySchema.parse(request.body);
    await saveEntry(recordId, 0, data, actor.id);
    await logActivity(actor.id, 'attendance.added', `staff #${recordId}: ${data.punchIn} to ${data.punchOut ?? 'open'}`);
    return reply.code(201).send({ ok: true });
  });

  app.put('/attendance/:id', edit, async (request) => {
    const actor = requireActor(request);
    const data = entrySchema.parse(request.body);
    const entry = await one<{ staffId: number; punchIn: Date; punchOut: Date | null }>(
      'SELECT staff_id AS "staffId", punch_in AS "punchIn", punch_out AS "punchOut" FROM attendance WHERE id = $1',
      [paramId(request)],
    );
    if (!entry) throw new HttpError(404, 'Entry not found');
    notOwn(actor, entry.staffId);
    await saveEntry(entry.staffId, paramId(request), data, actor.id);
    // The log keeps what it said before.
    await logActivity(
      actor.id,
      'attendance.corrected',
      `staff #${entry.staffId}: was ${entry.punchIn.toISOString()} to ${entry.punchOut?.toISOString() ?? 'open'}`,
    );
    return { ok: true };
  });

  // ---- Asking for a correction ----

  app.get('/me/corrections', (request) =>
    query(`${requestSelect} WHERE r.staff_id = $1 ORDER BY r.id DESC LIMIT 50`, [requireActor(request).id]),
  );

  app.post('/me/corrections', async (request, reply) => {
    const actor = requireActor(request);
    const data = z
      .strictObject({ entryId: id.nullable().default(null), punchIn: z.iso.datetime(), punchOut: z.iso.datetime(), reason: text(500).min(1, 'Say why') })
      .parse(request.body);
    if (!(await myToday(actor.id)).tracks) throw new HttpError(409, 'Attendance is not tracked for your account');
    checkTimes(data.punchIn, data.punchOut);
    if (Date.parse(data.punchIn) < Date.now() - CORRECTION_DAYS * 86_400_000) {
      throw new HttpError(400, `Only the last ${CORRECTION_DAYS} days can be corrected this way. Ask HR`);
    }
    await transaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(727302, $1)', [actor.id]);
      if (data.entryId) {
        const own = await client.query('SELECT punch_in FROM attendance WHERE id = $1 AND staff_id = $2', [data.entryId, actor.id]);
        if (!own.rowCount) throw new HttpError(404, 'Entry not found');
        // The entry being replaced must be as recent as the new times.
        if (own.rows[0].punch_in.getTime() < Date.now() - CORRECTION_DAYS * 86_400_000) {
          throw new HttpError(400, `Only the last ${CORRECTION_DAYS} days can be corrected this way. Ask HR`);
        }
      }
      const waiting = await client.query(
        `SELECT 1 FROM attendance_requests WHERE staff_id = $1 AND status = 'pending'
           AND (entry_id = $2 OR (punch_in < $4::timestamptz AND punch_out > $3::timestamptz))`,
        [actor.id, data.entryId, data.punchIn, data.punchOut],
      );
      if (waiting.rowCount) throw new HttpError(409, 'You already have a request waiting for that time');
      await client.query('INSERT INTO attendance_requests (staff_id, entry_id, punch_in, punch_out, reason) VALUES ($1, $2, $3, $4, $5)', [
        actor.id,
        data.entryId,
        data.punchIn,
        data.punchOut,
        data.reason,
      ]);
    });
    const person = await one<{ name: string }>(`SELECT ${staffName('s')} AS name FROM staff s WHERE id = $1`, [actor.id]);
    await notify(await approvers(), `${person!.name} asked for an attendance correction`, '/attendance', { except: actor.id });
    return reply.code(201).send({ ok: true });
  });

  app.post('/me/corrections/:id/cancel', async (request) => {
    const row = await one(`UPDATE attendance_requests SET status = 'cancelled' WHERE id = $1 AND staff_id = $2 AND status = 'pending' RETURNING id`, [
      paramId(request),
      requireActor(request).id,
    ]);
    if (!row) throw new HttpError(409, 'That request cannot be cancelled');
    return { ok: true };
  });

  app.get('/corrections', view, () => query(`${requestSelect} WHERE r.status = 'pending' ORDER BY r.id LIMIT 500`));

  app.post('/corrections/:id/decide', edit, async (request) => {
    const actor = requireActor(request);
    const data = z.strictObject({ approve: z.boolean(), note: text(500).default('') }).parse(request.body);
    const requestId = paramId(request);
    const found = await one<{ staffId: number; entryId: number | null; punchIn: Date; punchOut: Date; reason: string }>(
      `SELECT staff_id AS "staffId", entry_id AS "entryId", punch_in AS "punchIn", punch_out AS "punchOut", reason
       FROM attendance_requests WHERE id = $1 AND status = 'pending'`,
      [requestId],
    );
    if (!found) throw new HttpError(409, 'That request is no longer waiting');
    notOwn(actor, found.staffId);
    const status = data.approve ? 'approved' : 'rejected';
    const claim = async (client: pg.Pool | pg.PoolClient) => {
      const claimed = await client.query(
        `UPDATE attendance_requests SET status = $2, decided_by = $3, decided_at = now(), decision_note = $4 WHERE id = $1 AND status = 'pending'`,
        [requestId, status, actor.id, data.note],
      );
      if (!claimed.rowCount) throw new HttpError(409, 'That request is no longer waiting');
    };
    if (data.approve) {
      const entry = {
        punchIn: found.punchIn.toISOString(),
        punchOut: found.punchOut.toISOString(),
        note: `Requested: ${found.reason}`.slice(0, 500),
      };
      const before = found.entryId
        ? await one<{ punchIn: Date; punchOut: Date | null }>('SELECT punch_in AS "punchIn", punch_out AS "punchOut" FROM attendance WHERE id = $1', [found.entryId])
        : undefined;
      await saveEntry(found.staffId, found.entryId ?? 0, entry, actor.id, claim);
      // The log keeps what it said before.
      await logActivity(
        actor.id,
        'attendance.request.approved',
        `staff #${found.staffId}: ${before ? `was ${before.punchIn.toISOString()} to ${before.punchOut?.toISOString() ?? 'open'}, ` : ''}now ${entry.punchIn} to ${entry.punchOut}`,
      );
    } else {
      await claim(pool);
      await logActivity(actor.id, 'attendance.request.rejected', `request #${requestId}`);
    }
    await notify([found.staffId], `Your attendance correction was ${status}`, '/my-work', { except: actor.id });
    return { ok: true };
  });

  // ---- Leave calendar ----

  /**
   * One month of holidays, weekly days off and leave. Everyone sees their own leave; other
   * people's is shown only with the Employees permission.
   */
  app.get('/calendar', async (request) => {
    const actor = requireActor(request);
    const first = await monthOf(request);
    const everyone = can(actor, 'employees', 'view');
    const off = (await one<{ value: string }>(`SELECT value FROM settings WHERE key = 'weeklyOffDays'`))?.value ?? '0,6';
    return {
      month: first.slice(0, 7),
      everyone,
      weeklyOff: off === '' ? [] : off.split(',').map(Number),
      holidays: await query(`SELECT day, name FROM holidays WHERE day >= $1::date AND day < $1::date + interval '1 month' ORDER BY day`, [first]),
      leave: await query(
        `SELECT r.id, r.staff_id AS "staffId", ${staffName('s')} AS name, t.name AS type, r.from_date AS "from", r.to_date AS "to",
           r.days::float AS days, r.status
         FROM leave_requests r JOIN staff s ON s.id = r.staff_id JOIN leave_types t ON t.id = r.type_id
         WHERE r.status IN ('pending', 'approved') AND r.from_date < $1::date + interval '1 month' AND r.to_date >= $1::date
           AND ($2 OR r.staff_id = $3)
         ORDER BY r.from_date, name LIMIT 2000`,
        [first, everyone, actor.id],
      ),
    };
  });

  // ---- Leave ----

  app.get('/leave-types', () =>
    query('SELECT id, name, days_per_year::float AS "daysPerYear", active FROM leave_types ORDER BY id'),
  );
  app.post('/leave-types', edit, async (request, reply) => {
    const data = typeSchema.parse(request.body);
    const row = await one('INSERT INTO leave_types (name, days_per_year, active) VALUES ($1, $2, $3) RETURNING id', [data.name, data.daysPerYear, data.active]);
    return reply.code(201).send(row);
  });
  app.put('/leave-types/:id', edit, async (request) => {
    const data = typeSchema.parse(request.body);
    const row = await one('UPDATE leave_types SET name = $2, days_per_year = $3, active = $4 WHERE id = $1 RETURNING id', [
      paramId(request),
      data.name,
      data.daysPerYear,
      data.active,
    ]);
    if (!row) throw new HttpError(404, 'Leave type not found');
    return row;
  });

  app.get('/holidays', () => query("SELECT day, name FROM holidays WHERE day >= company_today() - interval '1 year' ORDER BY day"));
  app.post('/holidays', edit, async (request, reply) => {
    const data = z.strictObject({ day: date, name: text(100).min(1) }).parse(request.body);
    await query('INSERT INTO holidays (day, name) VALUES ($1, $2)', [data.day, data.name]);
    return reply.code(201).send({ ok: true });
  });
  app.delete('/holidays/:day', edit, async (request) => {
    const { day } = z.object({ day: date }).parse(request.params);
    await query('DELETE FROM holidays WHERE day = $1', [day]);
    return { ok: true };
  });

  app.get('/me/leave', async (request) => {
    const actor = requireActor(request);
    const year = (await companyToday()).slice(0, 4);
    return {
      year,
      balances: await balances(actor.id, year),
      requests: await query(`${leaveSelect} WHERE r.staff_id = $1 ORDER BY r.from_date DESC, r.id DESC LIMIT 100`, [actor.id]),
    };
  });

  app.get('/employees/:id/leave', async (request) => {
    const { recordId } = await employeeFor(request, 'view');
    const year = (await companyToday()).slice(0, 4);
    return {
      year,
      balances: await balances(recordId, year),
      requests: await query(`${leaveSelect} WHERE r.staff_id = $1 ORDER BY r.from_date DESC, r.id DESC LIMIT 100`, [recordId]),
    };
  });

  app.get('/leave', view, (request) => {
    const { status } = z.object({ status: z.enum(['pending', 'approved', 'rejected', 'cancelled', 'all']).default('pending') }).parse(request.query);
    return query(`${leaveSelect} WHERE $1 = 'all' OR r.status = $1 ORDER BY r.from_date DESC, r.id DESC LIMIT 500`, [status]);
  });

  app.post('/me/leave', async (request, reply) => {
    const actor = requireActor(request);
    const data = z
      .strictObject({ typeId: id, from: date, to: date, halfDay: z.boolean().default(false), reason: text(1000).default('') })
      .parse(request.body);
    if (data.to < data.from) throw new HttpError(400, 'The last day is before the first');
    if (data.from.slice(0, 4) !== data.to.slice(0, 4)) throw new HttpError(400, 'Ask for each calendar year separately');
    if (data.halfDay && data.from !== data.to) throw new HttpError(400, 'A half day starts and ends on the same date');
    if (!(await one('SELECT 1 FROM leave_types WHERE id = $1 AND active', [data.typeId]))) throw new HttpError(400, 'Choose a leave type');
    const count = await workingDays(data.from, data.to);
    if (count === 0) throw new HttpError(400, 'There is no working day in those dates');
    await transaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(727302, $1)', [actor.id]);
      const clash = await client.query(
        `SELECT 1 FROM leave_requests WHERE staff_id = $1 AND status IN ('pending', 'approved') AND from_date <= $3 AND to_date >= $2`,
        [actor.id, data.from, data.to],
      );
      if (clash.rowCount) throw new HttpError(409, 'You already have leave on some of those days');
      await client.query('INSERT INTO leave_requests (staff_id, type_id, from_date, to_date, days, reason) VALUES ($1, $2, $3, $4, $5, $6)', [
        actor.id,
        data.typeId,
        data.from,
        data.to,
        data.halfDay ? 0.5 : count,
        data.reason,
      ]);
    });
    const person = await one<{ name: string }>(`SELECT ${staffName('s')} AS name FROM staff s WHERE id = $1`, [actor.id]);
    await notify(await approvers(), `${person!.name} asked for leave`, '/leave', { except: actor.id });
    return reply.code(201).send({ ok: true });
  });

  app.post('/leave/:id/cancel', async (request) => {
    const actor = requireActor(request);
    // Their own while it is pending, or approved but not yet begun. HR can cancel other people's.
    const hr = can(actor, 'employees', 'edit');
    const row = await one(
      `UPDATE leave_requests SET status = 'cancelled' WHERE id = $1 AND status IN ('pending', 'approved')
         AND (($2 AND (staff_id <> $3 OR $4)) OR (staff_id = $3 AND (status = 'pending' OR from_date > company_today()))) RETURNING id`,
      [paramId(request), hr, actor.id, actor.isAdmin],
    );
    if (!row) throw new HttpError(409, 'That leave cannot be cancelled');
    await logActivity(actor.id, 'leave.cancelled', `request #${paramId(request)}`);
    return { ok: true };
  });

  app.post('/leave/:id/decide', edit, async (request) => {
    const actor = requireActor(request);
    const data = z.strictObject({ approve: z.boolean(), note: text(500).default('') }).parse(request.body);
    const found = await one<{ staffId: number }>('SELECT staff_id AS "staffId" FROM leave_requests WHERE id = $1', [paramId(request)]);
    if (!found) throw new HttpError(404, 'Leave request not found');
    notOwn(actor, found.staffId);
    const status = data.approve ? 'approved' : 'rejected';
    const row = await one(
      `UPDATE leave_requests SET status = $2, decided_by = $3, decided_at = now(), decision_note = $4 WHERE id = $1 AND status = 'pending' RETURNING id`,
      [paramId(request), status, actor.id, data.note],
    );
    if (!row) throw new HttpError(409, 'That request is no longer waiting');
    await notify([found.staffId], `Your leave was ${status}`, '/my-work', { except: actor.id });
    await logActivity(actor.id, `leave.${status}`, `request #${paramId(request)}`);
    return { ok: true };
  });
}
