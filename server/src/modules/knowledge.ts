// Knowledge base. Bodies are plain text, so nothing written here can run in a browser.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { one, pool, query } from '../lib/db.js';
import { allow, HttpError, logActivity, requireActor } from '../lib/http.js';
import { companyName } from '../lib/mail.js';
import { can, type Actor } from '../lib/permissions.js';
import { bind, id, insertRow, likeTerm, paramId, queryId, text, updateRow } from '../lib/records.js';

const COLUMNS = { position: 'position', groupId: 'group_id', title: 'title', body: 'body', published: 'published', internal: 'internal', createdBy: 'created_by' };
const shape = { position: z.number().int().min(0).max(10_000), groupId: id, title: text().min(1), body: text(100_000), published: z.boolean(), internal: z.boolean() };

/** Drafts are visible only to people who can write or edit articles. */
const published = (actor: Actor) => (can(actor, 'knowledge_base', 'create') || can(actor, 'knowledge_base', 'edit') ? 'TRUE' : 'a.published');

const select = `SELECT a.id, a.position, a.group_id AS "groupId", g.name AS "group", a.title, a.published, a.internal, a.updated_at AS "updatedAt",
  a.views, (SELECT count(*)::int FROM kb_votes v WHERE v.article_id = a.id AND v.helpful) AS helpful,
  (SELECT count(*)::int FROM kb_votes v WHERE v.article_id = a.id AND NOT v.helpful) AS "notHelpful"
  FROM kb_articles a JOIN kb_groups g ON g.id = a.group_id`;

/** For people without an account. Everything here needs the setting on, published, and not internal. */
export async function publicKnowledgeRoutes(app: FastifyInstance) {
  const limited = { config: { rateLimit: { max: 120, timeWindow: '5 minutes' } } };
  const requireOpen = async () => {
    const setting = await one<{ value: string }>("SELECT value FROM settings WHERE key = 'publicKnowledgeBase'");
    if (setting?.value !== 'yes') throw new HttpError(404, 'Help articles are not available');
  };
  const shown = 'a.published AND NOT a.internal';

  app.get('/', limited, async (request) => {
    await requireOpen();
    const { search } = z.object({ search: text(100).optional() }).parse(request.query);
    const params: unknown[] = [];
    const where = [shown];
    if (search) {
      const term = bind(params, likeTerm(search));
      where.push(`(a.title ILIKE ${term} OR a.body ILIKE ${term})`);
    }
    return {
      company: await companyName(),
      articles: await query(
        `SELECT a.id, g.name AS "group", a.title FROM kb_articles a JOIN kb_groups g ON g.id = a.group_id
         WHERE ${where.join(' AND ')} ORDER BY g.position, g.name, a.position, a.title LIMIT 500`,
        params,
      ),
    };
  });

  app.get('/:id', limited, async (request) => {
    await requireOpen();
    const article = await one(
      `SELECT a.id, g.name AS "group", a.title, a.body FROM kb_articles a JOIN kb_groups g ON g.id = a.group_id WHERE a.id = $1 AND ${shown}`,
      [paramId(request)],
    );
    if (!article) throw new HttpError(404, 'Article not found');
    await query('UPDATE kb_articles SET views = views + 1 WHERE id = $1', [paramId(request)]);
    return article;
  });
}

export async function knowledgeRoutes(app: FastifyInstance) {
  const view = { preHandler: allow('knowledge_base', 'view') };

  app.get('/', view, async (request) => {
    const filters = z.object({ search: text().optional(), group: queryId.optional() }).parse(request.query);
    const params: unknown[] = [];
    const where = [published(requireActor(request))];
    if (filters.search) {
      const term = bind(params, likeTerm(filters.search));
      where.push(`(a.title ILIKE ${term} OR a.body ILIKE ${term})`);
    }
    if (filters.group) where.push(`a.group_id = ${bind(params, filters.group)}`);
    return {
      groups: await query('SELECT id, name FROM kb_groups ORDER BY position, name'),
      articles: await query(`${select} WHERE ${where.join(' AND ')} ORDER BY g.position, g.name, a.position, a.title LIMIT 500`, params),
    };
  });

  app.get('/:id', view, async (request) => {
    const article = await one(`SELECT x.*, k.body FROM (${select} WHERE a.id = $1 AND ${published(requireActor(request))}) x
      JOIN kb_articles k ON k.id = x.id`, [paramId(request)]);
    if (!article) throw new HttpError(404, 'Article not found');
    return article;
  });

  app.post('/', { preHandler: allow('knowledge_base', 'create') }, async (request, reply) => {
    const actor = requireActor(request);
    const data = z.strictObject(shape).partial().required({ groupId: true, title: true }).parse(request.body);
    const articleId = await insertRow(pool, 'kb_articles', COLUMNS, { ...data, createdBy: actor.id });
    await logActivity(actor.id, 'article.created', data.title);
    return reply.code(201).send({ id: articleId });
  });

  app.patch('/:id', { preHandler: allow('knowledge_base', 'edit') }, async (request) => {
    const articleId = paramId(request);
    const data = z.strictObject(shape).partial().parse(request.body);
    if (!(await one('SELECT 1 FROM kb_articles WHERE id = $1', [articleId]))) throw new HttpError(404, 'Article not found');
    await updateRow(pool, 'kb_articles', COLUMNS, articleId, data);
    await query('UPDATE kb_articles SET updated_at = now() WHERE id = $1', [articleId]);
    await logActivity(requireActor(request).id, 'article.updated', `#${articleId}`);
    return { id: articleId };
  });

  app.delete('/:id', { preHandler: allow('knowledge_base', 'delete') }, async (request) => {
    await query('DELETE FROM kb_articles WHERE id = $1', [paramId(request)]);
    await logActivity(requireActor(request).id, 'article.deleted', `#${paramId(request)}`);
    return { ok: true };
  });

  app.post('/groups', { preHandler: allow('knowledge_base', 'create') }, async (request, reply) => {
    const data = z.strictObject({ name: text(80).min(1) }).parse(request.body);
    await insertRow(pool, 'kb_groups', { name: 'name' }, data);
    return reply.code(201).send({ ok: true });
  });

  app.patch('/groups/:id', { preHandler: allow('knowledge_base', 'edit') }, async (request) => {
    const data = z.strictObject({ name: text(80).min(1) }).parse(request.body);
    const found = await one('UPDATE kb_groups SET name = $2 WHERE id = $1 RETURNING id', [paramId(request), data.name]);
    if (!found) throw new HttpError(404, 'Group not found');
    return { ok: true };
  });

  /** The group ids in the order wanted. */
  app.post('/groups/order', { preHandler: allow('knowledge_base', 'edit') }, async (request) => {
    const { ids } = z.strictObject({ ids: z.array(id).max(500) }).parse(request.body);
    await query('UPDATE kb_groups g SET position = x.position FROM unnest($1::int[]) WITH ORDINALITY x(id, position) WHERE g.id = x.id', [ids]);
    return { ok: true };
  });

  app.delete('/groups/:id', { preHandler: allow('knowledge_base', 'delete') }, async (request) => {
    // Refused by the database while the group still has articles.
    await query('DELETE FROM kb_groups WHERE id = $1', [paramId(request)]);
    return { ok: true };
  });
}
