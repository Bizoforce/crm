// Candidates put forward for client requirements. Seeing them needs both "resources" and access
// to the requirement; the rates (what is charged and what is paid) need the "rates" permission too.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { companyName, mailConnected, sendUnqueued } from '../lib/mail.js';
import { companyToday } from '../lib/company.js';
import { one, pool, query, transaction } from '../lib/db.js';
import { HttpError, logActivity, requireActor, signedIn } from '../lib/http.js';
import { can, type Action, type Actor } from '../lib/permissions.js';
import { bind, id, likeTerm, page, PAGE_SIZE, paramId, queryId, staffName, text } from '../lib/records.js';
import { checkRates, hideRates, RATE_KEYS, rateShape } from '../lib/rates.js';
import { uploadDir } from './files.js';
import { seenOpportunity, visibleOpportunities } from './opportunities.js';
import { createDeployment } from './resources.js';

export const SUBMISSION_STAGES = ['shortlisted', 'submitted', 'interview', 'selected', 'offered', 'joined', 'rejected', 'withdrawn'] as const;
const CLOSED = `('joined', 'rejected', 'withdrawn')`;

function need(actor: Actor, action: Action) {
  if (!can(actor, 'resources', action)) throw new HttpError(403, 'You do not have permission for this');
}

const select = `SELECT x.id, x.opportunity_id AS "opportunityId", o.title AS requirement, o.customer_id AS "customerId", k.company AS customer,
  x.candidate_id AS "candidateId", c.name AS candidate, c.title AS "candidateTitle", x.stage, x.submitted_on AS "submittedOn",
  x.interview_at AS "interviewAt", x.feedback, x.notes, x.bill_rate::text AS "billRate", x.pay_rate::text AS "payRate", x.rate_unit AS "rateUnit",
  x.currency_id AS "currencyId", cu.code AS currency, x.owner_id AS "ownerId", ${staffName('s')} AS owner, x.updated_at AS "updatedAt"
  FROM submissions x JOIN opportunities o ON o.id = x.opportunity_id JOIN customers k ON k.id = o.customer_id
  JOIN candidates c ON c.id = x.candidate_id LEFT JOIN currencies cu ON cu.id = x.currency_id LEFT JOIN staff s ON s.id = x.owner_id`;

interface Row {
  id: number;
  opportunityId: number;
  candidateId: number;
  candidate: string;
  customerId: number;
  customer: string;
  requirement: string;
  stage: string;
  billRate: string | null;
  payRate: string | null;
  rateUnit: string;
  currencyId: number | null;
  ownerId: number | null;
  interviewAt: Date | null;
}

/** One submission the person may work with. Others look missing. */
async function findFor(actor: Actor, submissionId: number, action: Action) {
  need(actor, 'view');
  need(actor, action);
  const row = await one<Row>(`${select} WHERE x.id = $1`, [submissionId]);
  if (!row) throw new HttpError(404, 'Submission not found');
  await seenOpportunity(actor, row.opportunityId);
  return row;
}

const record = (client: pg.PoolClient | pg.Pool, submissionId: number, staffId: number, detail: string) =>
  client.query('INSERT INTO submission_events (submission_id, detail, staff_id) VALUES ($1, $2, $3)', [submissionId, detail.slice(0, 500), staffId]);

/** Things worth knowing before a person is put forward. None of them stops it. */
async function warnings(candidateId: number, customerId: number, opportunityId: number) {
  const found: string[] = [];
  const elsewhere = await one(
    `SELECT 1 FROM submissions x JOIN opportunities o ON o.id = x.opportunity_id
     WHERE x.candidate_id = $1 AND o.customer_id = $2 AND o.id <> $3 AND x.stage <> 'shortlisted'`,
    [candidateId, customerId, opportunityId],
  );
  if (elsewhere) found.push('This person has been put forward to this client before.');
  const busy = await one<{ company: string }>(
    `SELECT k.company FROM deployments d JOIN customers k ON k.id = d.customer_id
     WHERE d.candidate_id = $1 AND d.status = 'active' AND (d.end_date IS NULL OR d.end_date >= company_today()) LIMIT 1`,
    [candidateId],
  );
  if (busy) found.push(`This person is deployed at ${busy.company}.`);
  return found;
}

const updateSchema = z.strictObject({
  stage: z.enum(SUBMISSION_STAGES),
  interviewAt: z.iso.datetime().nullable().default(null),
  feedback: text(5000).default(''),
  notes: text(5000).default(''),
  ownerId: id.nullable().optional(),
  ...rateShape,
});

const MAX_ATTACHED = 8 * 1024 * 1024;

export async function submissionRoutes(app: FastifyInstance) {
  app.addHook('preHandler', signedIn);

  app.get('/', async (request) => {
    const actor = requireActor(request);
    need(actor, 'view');
    const filters = z
      .object({
        search: text().optional(),
        stage: z.enum([...SUBMISSION_STAGES, 'current', 'all']).default('current'),
        opportunity: queryId.optional(),
        candidate: queryId.optional(),
        customer: queryId.optional(),
        page,
      })
      .parse(request.query);
    const params: unknown[] = [];
    const where = [visibleOpportunities(actor, params)];
    // One requirement's or one person's page shows every stage.
    if (filters.stage === 'current') {
      if (!filters.opportunity && !filters.candidate) where.push(`x.stage NOT IN ${CLOSED}`);
    } else if (filters.stage !== 'all') where.push(`x.stage = ${bind(params, filters.stage)}`);
    if (filters.opportunity) where.push(`x.opportunity_id = ${bind(params, filters.opportunity)}`);
    if (filters.candidate) where.push(`x.candidate_id = ${bind(params, filters.candidate)}`);
    if (filters.customer) where.push(`o.customer_id = ${bind(params, filters.customer)}`);
    if (filters.search) {
      const term = bind(params, likeTerm(filters.search));
      where.push(`(c.name ILIKE ${term} OR k.company ILIKE ${term} OR o.title ILIKE ${term})`);
    }
    const condition = where.join(' AND ');
    const total = (
      await one<{ total: number }>(
        `SELECT count(*)::int AS total FROM submissions x JOIN opportunities o ON o.id = x.opportunity_id
         JOIN customers k ON k.id = o.customer_id JOIN candidates c ON c.id = x.candidate_id WHERE ${condition}`,
        params,
      )
    )!.total;
    const items = await query(`${select} WHERE ${condition} ORDER BY x.updated_at DESC, x.id DESC LIMIT ${PAGE_SIZE} OFFSET ${bind(params, (filters.page - 1) * PAGE_SIZE)}`, params);
    return { total, page: filters.page, items: hideRates(actor, items) };
  });

  /** People whose skills appear in the requirement, not yet put forward and not deployed. */
  app.get('/matches/:id', async (request) => {
    const actor = requireActor(request);
    need(actor, 'view');
    const requirement = await seenOpportunity(actor, paramId(request));
    const { search } = z.object({ search: text().optional() }).parse(request.query);
    const params: unknown[] = [requirement.id];
    const wanted = search ? `AND (c.name ILIKE ${bind(params, likeTerm(search))} OR array_to_string(c.skills, ' ') ILIKE $2 OR c.title ILIKE $2)` : '';
    return query(
      `SELECT * FROM (
         SELECT c.id, c.name, c.title, c.skills, c.experience_years::float AS "experienceYears", c.location,
           (SELECT count(*)::int FROM unnest(c.skills) skill
             WHERE lower(skill) = ANY (SELECT lower(trim(part)) FROM regexp_split_to_table(o.skills, '[,;|/]') part WHERE trim(part) <> '')) AS matched,
           (o.min_experience IS NULL OR COALESCE(c.experience_years, 0) >= o.min_experience) AS "enoughExperience"
         FROM candidates c CROSS JOIN opportunities o
         WHERE o.id = $1 AND c.status <> 'not_available' ${wanted}
           AND NOT EXISTS (SELECT 1 FROM submissions x WHERE x.opportunity_id = o.id AND x.candidate_id = c.id)
           AND NOT EXISTS (SELECT 1 FROM deployments d WHERE d.candidate_id = c.id AND d.status = 'active'
                             AND (d.end_date IS NULL OR d.end_date >= company_today()))
       ) found WHERE ${search ? 'TRUE' : 'matched > 0'}
       ORDER BY matched DESC, "enoughExperience" DESC, name LIMIT 50`,
      params,
    );
  });

  app.post('/', async (request, reply) => {
    const actor = requireActor(request);
    need(actor, 'view');
    need(actor, 'create');
    const data = z.strictObject({ opportunityId: id, candidateId: id }).parse(request.body);
    const requirement = await seenOpportunity(actor, data.opportunityId);
    if (!(await one('SELECT 1 FROM candidates WHERE id = $1', [data.candidateId]))) throw new HttpError(400, 'Candidate not found');
    const row = await one<{ id: number }>(
      `INSERT INTO submissions (opportunity_id, candidate_id, owner_id, created_by) VALUES ($1, $2, $3, $3)
       ON CONFLICT (opportunity_id, candidate_id) DO NOTHING RETURNING id`,
      [requirement.id, data.candidateId, actor.id],
    );
    if (!row) throw new HttpError(409, 'This person is already on that requirement');
    await record(pool, row.id, actor.id, 'Shortlisted');
    await logActivity(actor.id, 'submission.created', `#${row.id} for requirement #${requirement.id}`);
    return reply.code(201).send({ id: row.id, warnings: await warnings(data.candidateId, requirement.customerId, requirement.id) });
  });

  app.get('/:id', async (request) => {
    const actor = requireActor(request);
    const row = await findFor(actor, paramId(request), 'view');
    return {
      ...hideRates(actor, [row])[0],
      warnings: await warnings(row.candidateId, row.customerId, row.opportunityId),
      hasDeployment: !!(await one(`SELECT 1 FROM deployments WHERE submission_id = $1 AND status <> 'cancelled'`, [row.id])),
      events: await query(
        `SELECT e.id, e.detail, e.created_at AS "createdAt", ${staffName('s')} AS author
         FROM submission_events e LEFT JOIN staff s ON s.id = e.staff_id WHERE e.submission_id = $1 ORDER BY e.id DESC`,
        [row.id],
      ),
      contacts: await query(
        `SELECT id, concat_ws(' ', first_name, last_name) AS name, email FROM contacts
         WHERE customer_id = $1 AND active AND email <> '' ORDER BY is_primary DESC, id`,
        [row.customerId],
      ),
      files: await query('SELECT id, name, size, resume FROM attachments WHERE candidate_id = $1 ORDER BY resume DESC, id DESC', [row.candidateId]),
    };
  });

  app.put('/:id', async (request) => {
    const actor = requireActor(request);
    const before = await findFor(actor, paramId(request), 'edit');
    const data = updateSchema.parse(request.body);
    checkRates(actor, data);
    if (data.stage === 'joined' && before.stage !== 'joined') {
      throw new HttpError(409, 'To mark someone as joined, create their deployment with the start date');
    }
    const interview = data.interviewAt ? new Date(data.interviewAt) : null;
    // The box on screen holds no seconds, so only a change of minute is a new time.
    const minute = (moment: Date | null | undefined) => (moment ? Math.floor(moment.getTime() / 60_000) : null);
    const moved = minute(interview) !== minute(before.interviewAt);
    await transaction(async (client) => {
      await client.query('SELECT 1 FROM submissions WHERE id = $1 FOR UPDATE', [before.id]);
      if (data.stage !== 'joined' && (await client.query(`SELECT 1 FROM deployments WHERE submission_id = $1 AND status <> 'cancelled'`, [before.id])).rowCount) {
        throw new HttpError(409, 'This person has a deployment. End or cancel it first.');
      }
      await client.query(
        `UPDATE submissions SET stage = $2, interview_at = $3, feedback = $4, notes = $5, updated_at = now(),
           submitted_on = COALESCE(submitted_on, CASE WHEN $2 IN ('submitted', 'interview', 'selected', 'offered', 'joined') THEN company_today() END)
         WHERE id = $1`,
        [before.id, data.stage, interview, data.feedback, data.notes],
      );
      if (data.ownerId !== undefined) await client.query('UPDATE submissions SET owner_id = $2 WHERE id = $1', [before.id, data.ownerId]);
      const columns = { billRate: 'bill_rate', payRate: 'pay_rate', rateUnit: 'rate_unit', currencyId: 'currency_id' } as const;
      for (const key of RATE_KEYS) {
        if (data[key] !== undefined) await client.query(`UPDATE submissions SET ${columns[key]} = $2 WHERE id = $1`, [before.id, data[key]]);
      }
      if (data.stage !== before.stage) await record(client, before.id, actor.id, `${before.stage} → ${data.stage}`);
      const closed = ['joined', 'rejected', 'withdrawn'].includes(data.stage);
      if (moved || closed) await client.query('DELETE FROM reminders WHERE submission_id = $1 AND dismissed_at IS NULL', [before.id]);
      if (moved && interview) await record(client, before.id, actor.id, `Interview set for ${interview.toISOString()}`);
      if (moved && interview && !closed && interview.getTime() > Date.now()) {
        const owner = data.ownerId ?? before.ownerId ?? actor.id;
        const sees = await client.query(
          `SELECT 1 FROM staff s LEFT JOIN roles r ON r.id = s.role_id JOIN opportunities o ON o.id = $2 WHERE s.id = $1 AND s.active
             AND (s.is_admin OR (COALESCE(s.permissions, r.permissions) -> 'resources' ? 'view' AND (
               COALESCE(s.permissions, r.permissions) -> 'opportunities' ? 'view'
               OR (COALESCE(s.permissions, r.permissions) -> 'opportunities' ? 'view_own' AND s.id IN (o.owner_id, o.created_by)))))`,
          [owner, before.opportunityId],
        );
        // An hour ahead, to whoever owns the submission: it shows under their follow-ups.
        await client.query(
          'INSERT INTO reminders (staff_id, remind_at, text, opportunity_id, created_by, submission_id) VALUES ($1, $2, $3, $4, $5, $6)',
          [sees.rowCount ? owner : actor.id, new Date(interview.getTime() - 3_600_000), `Interview: ${before.candidate} (${before.customer})`, before.opportunityId, actor.id, before.id],
        );
      }
    });
    await logActivity(actor.id, 'submission.updated', `#${before.id} ${data.stage}`);
    return { ok: true };
  });

  app.delete('/:id', async (request) => {
    const actor = requireActor(request);
    const row = await findFor(actor, paramId(request), 'delete');
    await query('DELETE FROM submissions WHERE id = $1', [row.id]);
    await logActivity(actor.id, 'submission.deleted', `#${row.id}`);
    return { ok: true };
  });

  /**
   * Emails a candidate's profile to contacts of the client. The message never carries the person's
   * own email or phone, their vendor or what they are paid. Chosen files go as they are.
   */
  app.post('/:id/send', async (request) => {
    const actor = requireActor(request);
    const row = await findFor(actor, paramId(request), 'edit');
    const data = z
      .strictObject({
        contactIds: z.array(id).min(1, 'Choose who to send to').max(10),
        fileIds: z.array(id).max(5).default([]),
        message: text(5000).default(''),
        includeRate: z.boolean().default(false),
      })
      .parse(request.body);
    if (row.stage === 'rejected' || row.stage === 'withdrawn') throw new HttpError(409, 'This submission is closed');
    if (!mailConnected()) throw new HttpError(409, 'Email is not set up yet. Connect a mailbox under Setup, Email');
    if (data.includeRate && (!can(actor, 'rates', 'view') || !row.billRate)) throw new HttpError(403, 'There is no rate you can include');

    const contacts = await query<{ email: string; name: string }>(
      `SELECT email, first_name AS name FROM contacts WHERE id = ANY($1) AND customer_id = $2 AND active AND email <> ''`,
      [data.contactIds, row.customerId],
    );
    if (contacts.length !== data.contactIds.length) throw new HttpError(400, 'Choose contacts of this client');
    const files = await query<{ name: string; storedName: string; size: number }>(
      'SELECT name, stored_name AS "storedName", size FROM attachments WHERE id = ANY($1) AND candidate_id = $2',
      [data.fileIds, row.candidateId],
    );
    if (files.length !== data.fileIds.length) throw new HttpError(400, 'Choose files of this candidate');
    if (files.reduce((sum, file) => sum + file.size, 0) > MAX_ATTACHED) throw new HttpError(413, 'The files are larger than 8 MB together');

    const person = (await one<{ name: string; title: string; skills: string[]; years: number | null; location: string; currency: string | null }>(
      `SELECT c.name, c.title, c.skills, c.experience_years::float AS years, c.location, cu.code AS currency
       FROM submissions x JOIN candidates c ON c.id = x.candidate_id LEFT JOIN currencies cu ON cu.id = x.currency_id WHERE x.id = $1`,
      [row.id],
    ))!;
    const company = await companyName();
    const profile = [
      `Name: ${person.name}`,
      person.title && `Current title: ${person.title}`,
      person.years !== null && `Experience: ${person.years} years`,
      person.skills.length > 0 && `Skills: ${person.skills.join(', ')}`,
      person.location && `Location: ${person.location}`,
      data.includeRate && `Rate: ${person.currency} ${row.billRate} per ${row.rateUnit}`,
    ]
      .filter(Boolean)
      .join('\n');
    const attachments = await Promise.all(
      files.map(async (file) => ({ filename: file.name, content: await readFile(path.join(uploadDir(), file.storedName)) })),
    );
    const subject = `Candidate for ${row.requirement}: ${person.name}`.replace(/[\r\n]+/g, ' ').slice(0, 300);
    const sent: string[] = [];
    for (const contact of contacts) {
      try {
        await sendUnqueued(contact.email, subject, `Hello ${contact.name},\n\n${data.message ? `${data.message}\n\n` : ''}${profile}\n\nRegards,\n${company}`, attachments);
        sent.push(contact.email);
      } catch {
        break;
      }
    }
    if (sent.length) {
      await query(
        `UPDATE submissions SET stage = CASE WHEN stage = 'shortlisted' THEN 'submitted' ELSE stage END,
           submitted_on = COALESCE(submitted_on, $2::date), updated_at = now() WHERE id = $1`,
        [row.id, await companyToday()],
      );
      await record(pool, row.id, actor.id, `Profile emailed to ${sent.join(', ')}${files.length ? ` with ${files.length} file(s)` : ''}`);
      await logActivity(actor.id, 'submission.sent', `#${row.id}`);
    }
    if (sent.length < contacts.length) throw new HttpError(502, `The email could not be sent${sent.length ? ` to everyone. It reached ${sent.join(', ')}` : ''}`);
    return { sent: sent.length };
  });

  /** The person starts: a deployment is made with the agreed rates. */
  app.post('/:id/deploy', async (request, reply) => {
    const actor = requireActor(request);
    const row = await findFor(actor, paramId(request), 'edit');
    need(actor, 'create');
    const data = z
      .strictObject({
        startDate: z.iso.date(),
        endDate: z.iso.date().nullable().default(null),
        poId: id.nullable().default(null),
        vendorId: id.nullable().default(null),
        needsTimesheet: z.boolean().default(false),
      })
      .parse(request.body);
    if (row.stage === 'rejected' || row.stage === 'withdrawn') throw new HttpError(409, 'This submission is closed');
    const vendor = data.vendorId ?? (await one<{ id: number | null }>('SELECT vendor_id AS id FROM candidates WHERE id = $1', [row.candidateId]))!.id;
    const deploymentId = await transaction(async (client) => {
      const locked = await client.query(`SELECT 1 FROM submissions WHERE id = $1 AND stage NOT IN ('rejected', 'withdrawn') FOR UPDATE`, [row.id]);
      const already = await client.query(`SELECT 1 FROM deployments WHERE submission_id = $1 AND status <> 'cancelled'`, [row.id]);
      if (!locked.rowCount || already.rowCount) throw new HttpError(409, 'This submission already has a deployment');
      const made = await createDeployment(client, {
        candidateId: row.candidateId,
        customerId: row.customerId,
        vendorId: vendor,
        poId: data.poId,
        role: row.requirement.slice(0, 100),
        location: '',
        startDate: data.startDate,
        endDate: data.endDate ?? '',
        status: 'active',
        notes: '',
        needsTimesheet: data.needsTimesheet,
      });
      await client.query(
        `UPDATE deployments d SET submission_id = x.id, bill_rate = x.bill_rate, pay_rate = x.pay_rate, rate_unit = x.rate_unit, currency_id = x.currency_id
         FROM submissions x WHERE x.id = $2 AND d.id = $1`,
        [made, row.id],
      );
      await client.query(`UPDATE submissions SET stage = 'joined', updated_at = now() WHERE id = $1`, [row.id]);
      await record(client, row.id, actor.id, `Deployed from ${data.startDate}`);
      return made;
    });
    await logActivity(actor.id, 'deployment.created', `#${deploymentId} from submission #${row.id}`);
    return reply.code(201).send({ id: deploymentId });
  });
}
