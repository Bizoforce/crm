// Announcements, the staff newsfeed, goals and surveys.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { randomToken } from '../lib/crypto.js';
import { one, pool, query, transaction } from '../lib/db.js';
import { allow, HttpError, logActivity, requireActor, signedIn } from '../lib/http.js';
import { id, paramId, staffName, text, updateRow } from '../lib/records.js';
import { deleteWithFiles, fileRoutesFor } from './attachments.js';
import { companyName, mailConnected, queueEmail } from '../lib/mail.js';
import { can } from '../lib/permissions.js';
import { notify } from '../lib/notify.js';
import { webOrigin } from '../lib/tenant.js';

const announcements = (staffId: number) =>
  query(
    `SELECT a.id, a.title, a.body, a.show_staff AS "showStaff", a.show_portal AS "showPortal", a.created_at AS "createdAt",
       EXISTS (SELECT 1 FROM announcement_dismissals d WHERE d.announcement_id = a.id AND d.staff_id = $1) AS dismissed
     FROM announcements a ORDER BY a.id DESC LIMIT 100`,
    [staffId],
  );

const feed = (limit = 50) =>
  query(
    `SELECT p.id, p.body, p.pinned, (SELECT count(*)::int FROM post_likes l WHERE l.post_id = p.id) AS likes,
         COALESCE((SELECT json_agg(l.staff_id) FROM post_likes l WHERE l.post_id = p.id), '[]') AS "likedBy",
         COALESCE((SELECT json_agg(json_build_object('id', a.id, 'name', a.name) ORDER BY a.id) FROM attachments a WHERE a.post_id = p.id), '[]') AS files, p.created_at AS "createdAt", p.created_by AS "createdBy", ${staffName('s')} AS author,
       COALESCE((SELECT json_agg(json_build_object('id', c.id, 'body', c.body, 'createdBy', c.created_by, 'author', ${staffName('u')}) ORDER BY c.id)
         FROM posts c LEFT JOIN staff u ON u.id = c.created_by WHERE c.parent_id = p.id), '[]') AS comments
     FROM posts p LEFT JOIN staff s ON s.id = p.created_by WHERE p.parent_id IS NULL ORDER BY p.pinned DESC, p.id DESC LIMIT $1`,
    [limit],
  );

const PROGRESS = `CASE g.kind
  WHEN 'invoiced' THEN (SELECT COALESCE(sum(d.total), 0) FROM documents d WHERE d.kind = 'invoice' AND d.status = 'sent'
    AND d.currency_id = g.currency_id AND d.issue_date BETWEEN g.start_date AND g.end_date AND (g.staff_id IS NULL OR d.created_by = g.staff_id))
  WHEN 'collected' THEN (SELECT COALESCE(sum(p.amount), 0) FROM payments p JOIN documents d ON d.id = p.invoice_id
    WHERE d.currency_id = g.currency_id AND p.paid_on BETWEEN g.start_date AND g.end_date AND (g.staff_id IS NULL OR d.created_by = g.staff_id))
  WHEN 'leads_converted' THEN (SELECT count(*) FROM leads l WHERE company_date(l.converted_at) BETWEEN g.start_date AND g.end_date
    AND (g.staff_id IS NULL OR l.assigned_to = g.staff_id))
  WHEN 'new_leads' THEN (SELECT count(*) FROM leads l WHERE company_date(l.created_at) BETWEEN g.start_date AND g.end_date
    AND (g.staff_id IS NULL OR l.assigned_to = g.staff_id))
  WHEN 'tasks_completed' THEN (SELECT count(*) FROM tasks t WHERE company_date(t.completed_at) BETWEEN g.start_date AND g.end_date
    AND (g.staff_id IS NULL OR EXISTS (SELECT 1 FROM task_assignees a WHERE a.task_id = t.id AND a.staff_id = g.staff_id)))
  WHEN 'tickets_opened' THEN (SELECT count(*) FROM tickets t WHERE company_date(t.created_at) BETWEEN g.start_date AND g.end_date
    AND (g.staff_id IS NULL OR t.assigned_to = g.staff_id))
  ELSE (SELECT count(*) FROM customers k WHERE company_date(k.created_at) BETWEEN g.start_date AND g.end_date
    AND (g.staff_id IS NULL OR k.created_by = g.staff_id))
  END`;

const goalSchema = z.strictObject({
  title: text().min(1),
  kind: z.enum(['invoiced', 'collected', 'leads_converted', 'new_customers', 'new_leads', 'tasks_completed', 'tickets_opened']),
  target: z.string().regex(/^(?!0+(\.0+)?$)\d{1,12}(\.\d{1,2})?$/, 'Enter a target above zero'),
  currencyId: id.nullable().default(null),
  staffId: id.nullable().default(null),
  startDate: z.iso.date(),
  endDate: z.iso.date(),
});

const questionSchema = z
  .strictObject({
    text: text(500).min(1),
    type: z.enum(['text', 'choice', 'rating']),
    options: z.array(text(100).min(1)).max(20).default([]),
    required: z.boolean().default(false),
  })
  .refine((question) => question.type !== 'choice' || question.options.length >= 2, 'A choice question needs at least two options');

export async function extraRoutes(app: FastifyInstance) {
  app.addHook('preHandler', signedIn);

  app.get('/announcements', (request) => announcements(requireActor(request).id));
  app.post('/announcements', { preHandler: allow('announcements', 'create') }, async (request, reply) => {
    const actor = requireActor(request);
    const data = z
      .strictObject({ title: text().min(1), body: text(5000).default(''), showStaff: z.boolean(), showPortal: z.boolean() })
      .parse(request.body);
    await query('INSERT INTO announcements (title, body, show_staff, show_portal, created_by) VALUES ($1, $2, $3, $4, $5)', [
      data.title,
      data.body,
      data.showStaff,
      data.showPortal,
      actor.id,
    ]);
    await logActivity(actor.id, 'announcement.created', data.title);
    if (data.showStaff) {
      const everyone = await query<{ id: number }>('SELECT id FROM staff WHERE active');
      await notify(everyone.map((row) => row.id), `Announcement: ${data.title}`, '/', { except: actor.id, email: true });
    }
    return reply.code(201).send(await announcements(actor.id));
  });
  app.patch('/announcements/:id', { preHandler: allow('announcements', 'create') }, async (request) => {
    const actor = requireActor(request);
    const data = z
      .strictObject({ title: text().min(1), body: text(5000), showStaff: z.boolean(), showPortal: z.boolean() })
      .parse(request.body);
    const found = await one('UPDATE announcements SET title = $2, body = $3, show_staff = $4, show_portal = $5 WHERE id = $1 RETURNING id', [
      paramId(request),
      data.title,
      data.body,
      data.showStaff,
      data.showPortal,
    ]);
    if (!found) throw new HttpError(404, 'Announcement not found');
    await logActivity(actor.id, 'announcement.updated', data.title);
    return announcements(actor.id);
  });
  app.post('/announcements/:id/dismiss', async (request) => {
    const actor = requireActor(request);
    await query('INSERT INTO announcement_dismissals (announcement_id, staff_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [paramId(request), actor.id]);
    return announcements(actor.id);
  });
  app.delete('/announcements/:id', { preHandler: allow('announcements', 'delete') }, async (request) => {
    await query('DELETE FROM announcements WHERE id = $1', [paramId(request)]);
    return announcements(requireActor(request).id);
  });

  fileRoutesFor(app, '/posts/:id', 'posts', async (request) => {
    const postId = paramId(request);
    if (!(await one('SELECT 1 FROM posts WHERE id = $1 AND parent_id IS NULL', [postId]))) throw new HttpError(404, 'Post not found');
    return { actor: requireActor(request), recordId: postId };
  });

  app.get('/posts', (request) => {
    const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(1000).default(50) }).parse(request.query);
    return feed(limit);
  });

  /** A post or comment is rewritten by its author or an administrator. */
  app.patch('/posts/:id', async (request) => {
    const actor = requireActor(request);
    const { body } = z.strictObject({ body: text(5000).min(1) }).parse(request.body);
    const found = await one('UPDATE posts SET body = $4 WHERE id = $1 AND ($2 OR created_by = $3) RETURNING id', [
      paramId(request),
      actor.isAdmin,
      actor.id,
      body,
    ]);
    if (!found) throw new HttpError(404, 'Post not found');
    return feed();
  });
  app.post('/posts', async (request, reply) => {
    const actor = requireActor(request);
    const data = z.strictObject({ body: text(5000).min(1), parentId: id.nullable().default(null) }).parse(request.body);
    if (data.parentId && !(await one('SELECT 1 FROM posts WHERE id = $1 AND parent_id IS NULL', [data.parentId]))) {
      throw new HttpError(404, 'Post not found');
    }
    await query('INSERT INTO posts (parent_id, body, created_by) VALUES ($1, $2, $3)', [data.parentId, data.body, actor.id]);
    if (data.parentId) {
      const post = await one<{ createdBy: number | null }>('SELECT created_by AS "createdBy" FROM posts WHERE id = $1', [data.parentId]);
      await notify([post?.createdBy], 'Someone commented on your post', '/newsfeed', { except: actor.id, email: true });
    }
    return reply.code(201).send(await feed());
  });
  app.post('/posts/:id/like', async (request) => {
    const actor = requireActor(request);
    const postId = paramId(request);
    if (!(await one('SELECT 1 FROM posts WHERE id = $1 AND parent_id IS NULL', [postId]))) throw new HttpError(404, 'Post not found');
    // Pressing again takes the like back.
    const removed = await one('DELETE FROM post_likes WHERE post_id = $1 AND staff_id = $2 RETURNING post_id', [postId, actor.id]);
    if (!removed) {
      await query('INSERT INTO post_likes (post_id, staff_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [postId, actor.id]);
      const post = (await one<{ createdBy: number | null }>('SELECT created_by AS "createdBy" FROM posts WHERE id = $1', [postId]))!;
      // Liking, unliking and liking again tells the author once. Likes are not emailed.
      await notify([post.createdBy], 'Someone liked your post', '/newsfeed', { except: actor.id, dedupeKey: `like:${postId}:${actor.id}` });
    }
    return feed();
  });
  app.post('/posts/:id/pin', async (request) => {
    if (!requireActor(request).isAdmin) throw new HttpError(403, 'Only an administrator can pin posts');
    await query('UPDATE posts SET pinned = NOT pinned WHERE id = $1 AND parent_id IS NULL', [paramId(request)]);
    return feed();
  });
  app.delete('/posts/:id', async (request) => {
    const actor = requireActor(request);
    const postId = paramId(request);
    const found = await deleteWithFiles('posts', postId, async () => {
      const removed = await one('DELETE FROM posts WHERE id = $1 AND ($2 OR created_by = $3) RETURNING id', [postId, actor.isAdmin, actor.id]);
      // Nothing deleted means nothing on disk may be touched.
      if (!removed) throw new HttpError(404, 'Post not found');
      return removed;
    });
    if (!found) throw new HttpError(404, 'Post not found');
    return feed();
  });

  app.get('/goals', { preHandler: allow('goals', 'view') }, () =>
    query(
      `SELECT g.id, g.title, g.kind, g.target::text AS target, c.code AS currency, g.currency_id AS "currencyId", g.staff_id AS "staffId", ${staffName('s')} AS person,
         g.start_date AS "startDate", g.end_date AS "endDate", (${PROGRESS})::numeric(15,2)::text AS achieved,
         LEAST(100, floor((${PROGRESS}) * 100 / g.target))::int AS percent
       FROM goals g LEFT JOIN currencies c ON c.id = g.currency_id LEFT JOIN staff s ON s.id = g.staff_id ORDER BY g.end_date DESC, g.id DESC`,
    ),
  );
  const goalValues = (body: unknown) => {
    const data = goalSchema.parse(body);
    const isMoney = data.kind === 'invoiced' || data.kind === 'collected';
    if (isMoney && !data.currencyId) throw new HttpError(400, 'Choose a currency for a money goal');
    if (data.endDate < data.startDate) throw new HttpError(400, 'The end is before the start');
    return [data.title, data.kind, data.target, isMoney ? data.currencyId : null, data.staffId, data.startDate, data.endDate];
  };
  app.post('/goals', { preHandler: allow('goals', 'edit') }, async (request, reply) => {
    await query(
      'INSERT INTO goals (title, kind, target, currency_id, staff_id, start_date, end_date) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      goalValues(request.body),
    );
    return reply.code(201).send({ ok: true });
  });
  app.put('/goals/:id', { preHandler: allow('goals', 'edit') }, async (request) => {
    const found = await one(
      `UPDATE goals SET title = $1, kind = $2, target = $3, currency_id = $4, staff_id = $5, start_date = $6, end_date = $7
       WHERE id = $8 RETURNING id`,
      [...goalValues(request.body), paramId(request)],
    );
    if (!found) throw new HttpError(404, 'Goal not found');
    return { ok: true };
  });
  app.delete('/goals/:id', { preHandler: allow('goals', 'edit') }, async (request) => {
    await query('DELETE FROM goals WHERE id = $1', [paramId(request)]);
    return { ok: true };
  });
  app.get('/goals/choices', { preHandler: allow('goals', 'edit') }, async () => ({
    staff: await query(`SELECT id, ${staffName('s')} AS name FROM staff s WHERE active ORDER BY name`),
    currencies: await query('SELECT id, code FROM currencies ORDER BY is_base DESC, code'),
  }));

  app.get('/surveys', { preHandler: allow('surveys', 'view') }, () =>
    query(
      `SELECT s.id, s.title, s.token, s.active, (SELECT count(*)::int FROM survey_responses r WHERE r.survey_id = s.id) AS responses
       FROM surveys s ORDER BY s.id DESC`,
    ),
  );
  app.get('/surveys/:id', { preHandler: allow('surveys', 'view') }, async (request) => {
    const surveyId = paramId(request);
    const survey = await one('SELECT id, title, description, active FROM surveys WHERE id = $1', [surveyId]);
    if (!survey) throw new HttpError(404, 'Survey not found');
    const questions = await query<{ id: number; type: string }>('SELECT id, text, type, options, required FROM survey_questions WHERE survey_id = $1 ORDER BY position', [surveyId]);
    const responses = await query<{ answers: Record<string, string> }>('SELECT answers FROM survey_responses WHERE survey_id = $1 ORDER BY id DESC LIMIT 1000', [surveyId]);
    const results = questions.map((question) => {
      const values = responses.map((r) => r.answers[question.id]).filter(Boolean);
      const counts: Record<string, number> = {};
      if (question.type !== 'text') for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
      return { ...question, answered: values.length, counts, texts: question.type === 'text' ? values.slice(0, 100) : [] };
    });
    return { ...survey, total: responses.length, results };
  });
  app.post('/surveys', { preHandler: allow('surveys', 'create') }, async (request, reply) => {
    const data = z
      .strictObject({ title: text().min(1), description: text(2000).default(''), questions: z.array(questionSchema).min(1).max(30) })
      .parse(request.body);
    const surveyId = await transaction(async (client) => {
      const created = await client.query<{ id: number }>('INSERT INTO surveys (title, description, token) VALUES ($1, $2, $3) RETURNING id', [
        data.title,
        data.description,
        randomToken(),
      ]);
      for (const [position, question] of data.questions.entries()) {
        await client.query(
          'INSERT INTO survey_questions (survey_id, position, text, type, options, required) VALUES ($1, $2, $3, $4, $5, $6)',
          [created.rows[0].id, position, question.text, question.type, JSON.stringify(question.options), question.required],
        );
      }
      return created.rows[0].id;
    });
    await logActivity(requireActor(request).id, 'survey.created', data.title);
    return reply.code(201).send({ id: surveyId });
  });
  /**
   * Changes the wording of a survey. Answers are stored against question ids, so once there are
   * responses a question cannot be removed or change its type, and a choice cannot be taken away.
   */
  app.put('/surveys/:id', { preHandler: allow('surveys', 'create') }, async (request) => {
    const actor = requireActor(request);
    const surveyId = paramId(request);
    const data = z
      .strictObject({
        title: text().min(1),
        description: text(2000).default(''),
        questions: z
          .array(
            z
              .strictObject({
                id: id.optional(),
                text: text(500).min(1),
                type: z.enum(['text', 'choice', 'rating']),
                options: z.array(text(100).min(1)).max(20).default([]),
                required: z.boolean().default(false),
              })
              .refine((question) => question.type !== 'choice' || question.options.length >= 2, 'A choice question needs at least two options'),
          )
          .min(1)
          .max(30),
      })
      .parse(request.body);
    await transaction(async (client) => {
      const found = await client.query('SELECT 1 FROM surveys WHERE id = $1 FOR UPDATE', [surveyId]);
      if (!found.rowCount) throw new HttpError(404, 'Survey not found');
      const answered = (await client.query('SELECT 1 FROM survey_responses WHERE survey_id = $1 LIMIT 1', [surveyId])).rowCount! > 0;
      const old = (
        await client.query<{ id: number; type: string; options: string[] }>('SELECT id, type, options FROM survey_questions WHERE survey_id = $1', [surveyId])
      ).rows;
      const kept = new Set<number>();
      for (const question of data.questions) {
        if (question.id === undefined) continue;
        const before = old.find((row) => row.id === question.id);
        if (!before || kept.has(question.id)) throw new HttpError(400, 'That question is not part of this survey');
        kept.add(question.id);
        if (answered && (before.type !== question.type || before.options.some((option) => !question.options.includes(option)))) {
          throw new HttpError(409, 'There are responses: a question keeps its type and its choices. You can add choices.');
        }
      }
      const removed = old.filter((row) => !kept.has(row.id)).map((row) => row.id);
      if (answered && removed.length) throw new HttpError(409, 'There are responses: questions cannot be removed');
      await client.query('DELETE FROM survey_questions WHERE id = ANY($1)', [removed]);
      await client.query('UPDATE surveys SET title = $2, description = $3 WHERE id = $1', [surveyId, data.title, data.description]);
      for (const [position, question] of data.questions.entries()) {
        const values = [position, question.text, question.type, JSON.stringify(question.options), question.required];
        if (question.id === undefined) {
          await client.query(
            'INSERT INTO survey_questions (position, text, type, options, required, survey_id) VALUES ($1, $2, $3, $4, $5, $6)',
            [...values, surveyId],
          );
        } else {
          await client.query('UPDATE survey_questions SET position = $1, text = $2, type = $3, options = $4, required = $5 WHERE id = $6', [
            ...values,
            question.id,
          ]);
        }
      }
    });
    await logActivity(actor.id, 'survey.updated', data.title);
    return { ok: true };
  });
  app.patch('/surveys/:id', { preHandler: allow('surveys', 'create') }, async (request) => {
    const data = z.strictObject({ active: z.boolean() }).parse(request.body);
    await updateRow(pool, 'surveys', { active: 'active' }, paramId(request), data);
    return { ok: true };
  });
  /** Emails the survey's address to the primary contact of active customers, once per contact. */
  app.post('/surveys/:id/send', { preHandler: allow('surveys', 'create') }, async (request) => {
    const actor = requireActor(request);
    if (!can(actor, 'customers', 'view')) throw new HttpError(403, 'Sending to customers needs access to all of them');
    const { groupId } = z.strictObject({ groupId: id.nullable().default(null) }).parse(request.body ?? {});
    const survey = await one<{ id: number; title: string; token: string }>('SELECT id, title, token FROM surveys WHERE id = $1 AND active', [paramId(request)]);
    if (!survey) throw new HttpError(404, 'This survey is not open');
    const contacts = await query<{ id: number; email: string; name: string }>(
      `SELECT k.id, k.email, k.first_name AS name FROM contacts k JOIN customers c ON c.id = k.customer_id
       WHERE k.is_primary AND k.active AND c.active AND k.email <> ''
         AND ($1::int IS NULL OR EXISTS (SELECT 1 FROM customer_group_members m WHERE m.customer_id = c.id AND m.group_id = $1))
       LIMIT 2000`,
      [groupId],
    );
    const company = await companyName();
    let queued = 0;
    for (const contact of contacts) {
      const values = { name: contact.name, company, title: survey.title, url: `${webOrigin()}/survey/${survey.token}` };
      if (await queueEmail('survey', contact.email, values, `survey:${survey.id}:${contact.id}`)) queued++;
    }
    await logActivity(actor.id, 'survey.sent', `${survey.title} to ${queued}`);
    return { queued, held: !mailConnected() };
  });

  app.delete('/surveys/:id', { preHandler: allow('surveys', 'delete') }, async (request) => {
    await query('DELETE FROM surveys WHERE id = $1', [paramId(request)]);
    return { ok: true };
  });
}

/** Surveys are answered without signing in, through their public address. */
export async function publicSurveyRoutes(app: FastifyInstance) {
  const find = async (request: FastifyRequest) => {
    const token = z.string().max(100).parse((request.params as { token: string }).token);
    const survey = await one<{ id: number; title: string; description: string }>(
      'SELECT id, title, description FROM surveys WHERE token = $1 AND active',
      [token],
    );
    if (!survey) throw new HttpError(404, 'This survey is not open');
    const questions = await query<{ id: number; text: string; type: string; options: string[]; required: boolean }>(
      'SELECT id, text, type, options, required FROM survey_questions WHERE survey_id = $1 ORDER BY position',
      [survey.id],
    );
    return { ...survey, questions };
  };

  app.get('/:token', { config: { rateLimit: { max: 60, timeWindow: '10 minutes' } } }, async (request) => {
    const { id: _id, ...survey } = await find(request);
    return survey;
  });

  app.post('/:token', { config: { rateLimit: { max: 10, timeWindow: '10 minutes' } } }, async (request, reply) => {
    const survey = await find(request);
    const data = z
      .strictObject({ answers: z.record(z.string(), z.string().max(2000)), website: z.string().max(200).default('') })
      .parse(request.body);
    if (data.website) return reply.code(201).send({ ok: true });
    const known = new Set(survey.questions.map((q) => String(q.id)));
    if (Object.keys(data.answers).some((key) => !known.has(key))) throw new HttpError(400, 'Unknown question');
    const answers: Record<string, string> = {};
    for (const question of survey.questions) {
      const value = (data.answers[question.id] ?? '').trim();
      if (!value) {
        if (question.required) throw new HttpError(400, `Please answer: ${question.text}`);
        continue;
      }
      const valid = question.type === 'text' || (question.type === 'rating' ? /^[1-5]$/.test(value) : question.options.includes(value));
      if (!valid) throw new HttpError(400, `That is not an answer to: ${question.text}`);
      answers[question.id] = value;
    }
    await query('INSERT INTO survey_responses (survey_id, answers) VALUES ($1, $2)', [survey.id, answers]);
    return reply.code(201).send({ ok: true });
  });
}
