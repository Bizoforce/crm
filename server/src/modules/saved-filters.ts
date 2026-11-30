// A person's own saved searches on a list. They hold only what the screen's boxes hold, so
// they grant nothing: the list applies its usual permissions when a filter is used.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { one, query } from '../lib/db.js';
import { HttpError, requireActor, signedIn } from '../lib/http.js';
import { paramId, text } from '../lib/records.js';

const page = z.enum(['leads', 'customers', 'tasks']);

export async function savedFilterRoutes(app: FastifyInstance) {
  app.addHook('preHandler', signedIn);

  const list = (staffId: number, of: string) => query('SELECT id, name, filters FROM saved_filters WHERE staff_id = $1 AND page = $2 ORDER BY name', [staffId, of]);

  app.get('/', async (request) => list(requireActor(request).id, z.object({ page }).parse(request.query).page));

  app.post('/', async (request) => {
    const actor = requireActor(request);
    const data = z
      .strictObject({
        page,
        name: text(60).min(1),
        filters: z.record(z.string().max(30), z.string().max(200)).refine((value) => Object.keys(value).length <= 10, 'Too many filters'),
      })
      .parse(request.body);
    await query(
      `INSERT INTO saved_filters (staff_id, page, name, filters) VALUES ($1, $2, $3, $4)
       ON CONFLICT (staff_id, page, name) DO UPDATE SET filters = EXCLUDED.filters`,
      [actor.id, data.page, data.name, data.filters],
    );
    return list(actor.id, data.page);
  });

  app.delete('/:id', async (request) => {
    const found = await one('DELETE FROM saved_filters WHERE id = $1 AND staff_id = $2 RETURNING id', [paramId(request), requireActor(request).id]);
    if (!found) throw new HttpError(404, 'Saved filter not found');
    return { ok: true };
  });
}
