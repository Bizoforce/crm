// Monthly salary slips. "salaries" view and edit open up everyone's pay; without them a person
// sees only their own published slips. Amounts never go into the activity log.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { companyToday } from '../lib/company.js';
import { one, query, transaction } from '../lib/db.js';
import { allow, HttpError, logActivity, requireActor, signedIn } from '../lib/http.js';
import { fromUnits, toUnits } from '../lib/money.js';
import { notify } from '../lib/notify.js';
import { salarySlipPdf } from '../lib/pdf.js';
import { can, type Actor } from '../lib/permissions.js';
import { id, paramId, staffName, text } from '../lib/records.js';
import { decrypt, encrypt } from '../lib/secrets.js';

const amount = z.string().regex(/^\d{1,11}(\.\d{1,2})?$/, 'Enter an amount such as 25000 or 25000.50');
const lines = z.array(z.strictObject({ name: text(60).min(1, 'Name every line'), amount })).max(20);
const monthText = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Choose a month');

const PRIVATE = ['pan', 'uan', 'bankName', 'bankAccount'] as const;
type Private = Record<(typeof PRIVATE)[number], string>;
const NO_PRIVATE: Private = { pan: '', uan: '', bankName: '', bankAccount: '' };

const hide = (data: Private) => (PRIVATE.some((key) => data[key]) ? encrypt(JSON.stringify(data)) : '');
const reveal = (stored: string): Private => (stored ? { ...NO_PRIVATE, ...JSON.parse(decrypt(stored)) } : NO_PRIVATE);

type Lines = z.infer<typeof lines>;

function totals(earnings: Lines, deductions: Lines) {
  const sum = (list: Lines) => list.reduce((total, line) => total + toUnits(line.amount, 2), 0n);
  const gross = sum(earnings);
  const taken = sum(deductions);
  if (taken > gross) throw new HttpError(400, 'The deductions are more than the earnings');
  return { gross: fromUnits(gross), totalDeductions: fromUnits(taken), net: fromUnits(gross - taken) };
}

const tidy = (list: Lines) => list.map((line) => ({ name: line.name, amount: fromUnits(toUnits(line.amount, 2)) }));

/** Nobody but an administrator sets their own pay. */
function notOwn(actor: Actor, staffId: number) {
  if (staffId === actor.id && !actor.isAdmin) throw new HttpError(403, 'Someone else has to do this for your own salary');
}

const structureSchema = z.strictObject({
  currencyId: id,
  earnings: lines.min(1, 'Add at least one earning'),
  deductions: lines.default([]),
  pan: text(20).default(''),
  uan: text(30).default(''),
  bankName: text(100).default(''),
  bankAccount: text(40).default(''),
});

const slipSelect = `SELECT x.id, x.staff_id AS "staffId", ${staffName('s')} AS name, to_char(x.month, 'YYYY-MM') AS month, c.code AS currency,
  x.earnings, x.deductions, x.gross::text AS gross, x.total_deductions::text AS "totalDeductions", x.net::text AS net,
  x.lop_days::float AS "lopDays", x.note, x.status
  FROM salary_slips x JOIN staff s ON s.id = x.staff_id JOIN currencies c ON c.id = x.currency_id`;

interface Slip {
  id: number;
  staffId: number;
  name: string;
  month: string;
  currency: string;
  earnings: Lines;
  deductions: Lines;
  gross: string;
  totalDeductions: string;
  net: string;
  lopDays: number;
  note: string;
  status: 'draft' | 'published';
}

async function findSlip(slipId: number) {
  const slip = await one<Slip & Record<string, unknown>>(`${slipSelect} WHERE x.id = $1`, [slipId]);
  if (!slip) throw new HttpError(404, 'Salary slip not found');
  return slip;
}

/** One's own once published, or any with the permission. Others look missing. */
async function readableSlip(actor: Actor, slipId: number) {
  const slip = await findSlip(slipId);
  const own = slip.staffId === actor.id && slip.status === 'published';
  if (!own && !can(actor, 'salaries', 'view')) throw new HttpError(404, 'Salary slip not found');
  return slip;
}

async function draftFor(actor: Actor, slipId: number) {
  const slip = await findSlip(slipId);
  notOwn(actor, slip.staffId);
  if (slip.status !== 'draft') throw new HttpError(409, 'Withdraw the published slip before changing it');
  return slip;
}

/** Makes drafts of one month visible to their owners, and tells them. */
async function publish(actor: Actor, where: string, params: unknown[]) {
  const rows = await query<{ staffId: number; month: string }>(
    `UPDATE salary_slips SET status = 'published', published_at = now()
     WHERE status = 'draft' AND ($1 OR staff_id <> $2) AND ${where}
     RETURNING staff_id AS "staffId", to_char(month, 'YYYY-MM') AS month`,
    [actor.isAdmin, actor.id, ...params],
  );
  for (const row of rows) await notify([row.staffId], `Your salary slip for ${row.month} is ready`, '/my-work', { except: actor.id });
  if (rows.length) await logActivity(actor.id, 'salary.published', `${rows.length} slip(s) for ${rows[0].month}`);
  return rows.length;
}

export async function salaryRoutes(app: FastifyInstance) {
  app.addHook('preHandler', signedIn);
  const view = { preHandler: allow('salaries', 'view') };
  const edit = { preHandler: allow('salaries', 'edit') };

  // ---- Own slips ----

  app.get('/me', (request) => query(`${slipSelect} WHERE x.staff_id = $1 AND x.status = 'published' ORDER BY x.month DESC`, [requireActor(request).id]));

  // ---- What each person is paid ----

  app.get('/employees', view, () =>
    query(
      `SELECT s.id, ${staffName('s')} AS name, s.active, c.code AS currency,
         (SELECT sum((line ->> 'amount')::numeric) FROM jsonb_array_elements(p.earnings) line)::numeric(15,2)::text AS gross,
         COALESCE((SELECT sum((line ->> 'amount')::numeric) FROM jsonb_array_elements(p.deductions) line), 0)::numeric(15,2)::text AS deductions
       FROM staff s LEFT JOIN salary_structures p ON p.staff_id = s.id LEFT JOIN currencies c ON c.id = p.currency_id
       WHERE s.active OR p.staff_id IS NOT NULL ORDER BY s.active DESC, lower(s.first_name), lower(s.last_name)`,
    ),
  );

  app.get('/currencies', view, () => query('SELECT id, code AS name FROM currencies ORDER BY id'));

  app.get('/employees/:id', view, async (request) => {
    const person = await one<{ id: number; name: string }>(`SELECT id, ${staffName('s')} AS name FROM staff s WHERE id = $1`, [paramId(request)]);
    if (!person) throw new HttpError(404, 'Employee not found');
    const row = await one<{ currencyId: number; earnings: Lines; deductions: Lines; privateEnc: string }>(
      'SELECT currency_id AS "currencyId", earnings, deductions, private_enc AS "privateEnc" FROM salary_structures WHERE staff_id = $1',
      [person.id],
    );
    if (!row) return { ...person, structure: null };
    const { privateEnc, ...structure } = row;
    return { ...person, structure: { ...structure, ...reveal(privateEnc) } };
  });

  app.put('/employees/:id', edit, async (request) => {
    const actor = requireActor(request);
    const staffId = paramId(request);
    notOwn(actor, staffId);
    const data = structureSchema.parse(request.body);
    totals(data.earnings, data.deductions);
    if (!(await one('SELECT 1 FROM staff WHERE id = $1', [staffId]))) throw new HttpError(404, 'Employee not found');
    await query(
      `INSERT INTO salary_structures (staff_id, currency_id, earnings, deductions, private_enc, updated_by) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (staff_id) DO UPDATE SET currency_id = $2, earnings = $3, deductions = $4, private_enc = $5, updated_by = $6, updated_at = now()`,
      [staffId, data.currencyId, JSON.stringify(tidy(data.earnings)), JSON.stringify(tidy(data.deductions)), hide(data), actor.id],
    );
    await logActivity(actor.id, 'salary.structure', `staff #${staffId}`);
    return { ok: true };
  });

  /** Stops new slips for someone. Slips already made stay. */
  app.delete('/employees/:id', edit, async (request) => {
    const actor = requireActor(request);
    const staffId = paramId(request);
    notOwn(actor, staffId);
    await query('DELETE FROM salary_structures WHERE staff_id = $1', [staffId]);
    await logActivity(actor.id, 'salary.structure.removed', `staff #${staffId}`);
    return { ok: true };
  });

  // ---- Monthly slips ----

  app.get('/slips', view, (request) => {
    const { month } = z.object({ month: monthText }).parse(request.query);
    return query(`${slipSelect} WHERE x.month = $1 ORDER BY lower(s.first_name), lower(s.last_name)`, [`${month}-01`]);
  });

  /** A draft for everyone with a salary who worked in the month and has no slip for it yet. */
  app.post('/slips/generate', edit, async (request) => {
    const actor = requireActor(request);
    const { month } = z.strictObject({ month: monthText }).parse(request.body);
    if (month > (await companyToday()).slice(0, 7)) throw new HttpError(400, 'That month has not started');
    const first = `${month}-01`;
    const people = await query<{ staffId: number; name: string; partMonth: boolean; currencyId: number; earnings: Lines; deductions: Lines; privateEnc: string; person: object }>(
      `SELECT s.id AS "staffId", ${staffName('s')} AS name, p.currency_id AS "currencyId", p.earnings, p.deductions, p.private_enc AS "privateEnc",
         COALESCE(e.joined_on > $1::date, false) OR COALESCE(e.left_on < $1::date + interval '1 month' - interval '1 day', false) AS "partMonth",
         json_build_object('name', ${staffName('s')}, 'code', COALESCE(e.employee_code, ''), 'designation', COALESCE(e.designation, ''),
           'department', COALESCE(e.department, ''), 'joinedOn', e.joined_on) AS person
       FROM salary_structures p JOIN staff s ON s.id = p.staff_id LEFT JOIN employee_profiles e ON e.staff_id = s.id
       WHERE (s.active OR e.left_on >= $1::date)
         AND (e.joined_on IS NULL OR e.joined_on < $1::date + interval '1 month')
         AND (e.left_on IS NULL OR e.left_on >= $1::date)
         AND ($2 OR s.id <> $3)
         AND NOT EXISTS (SELECT 1 FROM salary_slips x WHERE x.staff_id = s.id AND x.month = $1::date)
       ORDER BY lower(s.first_name), lower(s.last_name)`,
      [first, actor.isAdmin, actor.id],
    );
    let made = 0;
    await transaction(async (client) => {
      for (const person of people) {
        const sums = totals(person.earnings, person.deductions);
        const added = await client.query(
          `INSERT INTO salary_slips (staff_id, month, currency_id, person, private_enc, earnings, deductions, gross, total_deductions, net, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) ON CONFLICT (staff_id, month) DO NOTHING`,
          [
            person.staffId,
            first,
            person.currencyId,
            person.person,
            person.privateEnc,
            JSON.stringify(person.earnings),
            JSON.stringify(person.deductions),
            sums.gross,
            sums.totalDeductions,
            sums.net,
            actor.id,
          ],
        );
        made += added.rowCount ?? 0;
      }
    });
    if (made) await logActivity(actor.id, 'salary.generated', `${made} slip(s) for ${month}`);
    // Whoever joined or left part-way is paid in full here until someone changes the figures.
    return { made, partMonth: people.filter((person) => person.partMonth).map((person) => person.name) };
  });

  app.post('/slips/publish', edit, async (request) => {
    const { month } = z.strictObject({ month: monthText }).parse(request.body);
    return { published: await publish(requireActor(request), 'month = $3', [`${month}-01`]) };
  });

  app.get('/slips/:id', async (request) => readableSlip(requireActor(request), paramId(request)));

  app.put('/slips/:id', edit, async (request) => {
    const actor = requireActor(request);
    const slip = await draftFor(actor, paramId(request));
    const data = z
      .strictObject({ earnings: lines.min(1, 'Add at least one earning'), deductions: lines, lopDays: z.number().min(0).max(31).multipleOf(0.5), note: text(500) })
      .parse(request.body);
    const [year, monthNumber] = slip.month.split('-').map(Number);
    if (data.lopDays > new Date(Date.UTC(year, monthNumber, 0)).getUTCDate()) throw new HttpError(400, 'The month does not have that many days');
    const sums = totals(data.earnings, data.deductions);
    const saved = await one(
      `UPDATE salary_slips SET earnings = $2, deductions = $3, gross = $4, total_deductions = $5, net = $6, lop_days = $7, note = $8
       WHERE id = $1 AND status = 'draft' RETURNING id`,
      [slip.id, JSON.stringify(tidy(data.earnings)), JSON.stringify(tidy(data.deductions)), sums.gross, sums.totalDeductions, sums.net, data.lopDays, data.note],
    );
    if (!saved) throw new HttpError(409, 'That slip was published a moment ago');
    await logActivity(actor.id, 'salary.slip.changed', `slip #${slip.id} for ${slip.month}`);
    return { ok: true };
  });

  app.post('/slips/:id/publish', edit, async (request) => {
    const actor = requireActor(request);
    const slip = await draftFor(actor, paramId(request));
    return { published: await publish(actor, 'id = $3', [slip.id]) };
  });

  app.post('/slips/:id/withdraw', edit, async (request) => {
    const actor = requireActor(request);
    const slip = await findSlip(paramId(request));
    notOwn(actor, slip.staffId);
    await query(`UPDATE salary_slips SET status = 'draft', published_at = NULL WHERE id = $1`, [slip.id]);
    await logActivity(actor.id, 'salary.withdrawn', `slip #${slip.id} for ${slip.month}`);
    return { ok: true };
  });

  app.delete('/slips/:id', edit, async (request) => {
    const actor = requireActor(request);
    const slip = await draftFor(actor, paramId(request));
    const removed = await one(`DELETE FROM salary_slips WHERE id = $1 AND status = 'draft' RETURNING id`, [slip.id]);
    if (!removed) throw new HttpError(409, 'That slip was published a moment ago');
    await logActivity(actor.id, 'salary.slip.deleted', `slip #${slip.id} for ${slip.month}`);
    return { ok: true };
  });

  app.get('/slips/:id/pdf', async (request, reply) => {
    const slip = await readableSlip(requireActor(request), paramId(request));
    const stored = (await one<{ person: Record<string, string | null>; privateEnc: string; days: number }>(
      `SELECT person, private_enc AS "privateEnc", extract(day FROM month + interval '1 month' - interval '1 day')::int AS days
       FROM salary_slips WHERE id = $1`,
      [slip.id],
    ))!;
    const secret = reveal(stored.privateEnc);
    const content = await salarySlipPdf({
      ...slip,
      person: stored.person,
      daysInMonth: stored.days,
      pan: secret.pan,
      uan: secret.uan,
      bankName: secret.bankName,
      // Enough to recognise the account without printing it.
      bankAccount: secret.bankAccount && `ending ${secret.bankAccount.slice(-4)}`,
    });
    return reply
      .header('Content-Type', 'application/pdf')
      .header('Content-Disposition', `attachment; filename="salary-slip-${slip.month}-${slip.id}.pdf"`)
      .header('Cache-Control', 'no-store')
      .send(content);
  });
}
