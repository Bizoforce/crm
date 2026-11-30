// Reusable wording. Each kind follows the permissions of what it is used on.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { one, query } from '../lib/db.js';
import { HttpError, logActivity, requireActor } from '../lib/http.js';
import { can, type Action, type Feature } from '../lib/permissions.js';
import { paramId, text } from '../lib/records.js';

const FEATURES = {
  contract: ['contracts'],
  terms: ['proposals', 'estimates', 'invoices', 'credit_notes'],
  checklist: ['tasks'],
} as const satisfies Record<string, readonly Feature[]>;
type Kind = keyof typeof FEATURES;
const kindSchema = z.enum(['contract', 'terms', 'checklist']);

function allowed(request: FastifyRequest, kind: Kind, actions: Action[]) {
  const actor = requireActor(request);
  if (!FEATURES[kind].some((feature) => actions.some((action) => can(actor, feature, action)))) {
    throw new HttpError(403, 'You do not have permission for this');
  }
  return actor;
}

export const findTemplate = (templateId: number, kind: Kind) =>
  one<{ body: string }>('SELECT body FROM templates WHERE id = $1 AND kind = $2', [templateId, kind]);

export async function templateRoutes(app: FastifyInstance) {
  app.get('/', async (request) => {
    const { kind } = z.object({ kind: kindSchema }).parse(request.query);
    allowed(request, kind, ['view', 'view_own', 'create', 'edit']);
    return query('SELECT id, name, body FROM templates WHERE kind = $1 ORDER BY name', [kind]);
  });

  app.post('/', async (request, reply) => {
    const data = z.strictObject({ kind: kindSchema, name: text(80).min(1), body: text(50_000).min(1) }).parse(request.body);
    const actor = allowed(request, data.kind, ['create', 'edit']);
    // Saving under a name that exists replaces it.
    await query(
      'INSERT INTO templates (kind, name, body) VALUES ($1, $2, $3) ON CONFLICT (kind, name) DO UPDATE SET body = EXCLUDED.body',
      [data.kind, data.name, data.body],
    );
    await logActivity(actor.id, 'template.saved', data.name);
    return reply.code(201).send({ ok: true });
  });

  app.delete('/:id', async (request) => {
    const found = await one<{ id: number; kind: Kind; name: string }>('SELECT id, kind, name FROM templates WHERE id = $1', [paramId(request)]);
    if (!found) throw new HttpError(404, 'Template not found');
    const actor = allowed(request, found.kind, ['delete']);
    await query('DELETE FROM templates WHERE id = $1', [found.id]);
    await logActivity(actor.id, 'template.deleted', found.name);
    return { ok: true };
  });
}
