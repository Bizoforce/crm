import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { one, query } from '../lib/db.js';
import { allow, HttpError, idParam, logActivity, requireActor } from '../lib/http.js';
import { covers, FEATURES, isSensitive, permissionsSchema, type Actor, type Permissions } from '../lib/permissions.js';

const roleSchema = z.object({ name: z.string().trim().min(1).max(100), permissions: permissionsSchema });

interface Role {
  id: number;
  name: string;
  permissions: Permissions;
  staffCount: number;
}

const findRole = async (id: number) => {
  const role = await one<Role>(
    'SELECT id, name, permissions, (SELECT count(*)::int FROM staff WHERE role_id = roles.id) AS "staffCount" FROM roles WHERE id = $1',
    [id],
  );
  if (!role) throw new HttpError(404, 'Role not found');
  return role;
};

function assertCovers(actor: Actor, permissions: unknown) {
  if (!covers(actor, permissions as Permissions)) throw new HttpError(403, 'You cannot manage access you do not have');
  if (!actor.isAdmin && isSensitive(permissions as Permissions)) {
    throw new HttpError(403, 'Only an administrator can manage salary or HR editing access');
  }
}

export async function roleRoutes(app: FastifyInstance) {
  app.get('/', { preHandler: allow('roles', 'view') }, () =>
    query(
      `SELECT id, name, permissions,
         json_build_object('staff', (SELECT count(*) FROM staff WHERE role_id = roles.id)) AS "_count"
       FROM roles ORDER BY name`,
    ),
  );

  app.get('/features', { preHandler: allow('roles', 'view') }, async () => FEATURES);

  app.post('/', { preHandler: allow('roles', 'create') }, async (request, reply) => {
    const actor = requireActor(request);
    const data = roleSchema.parse(request.body);
    assertCovers(actor, data.permissions);
    const role = await one('INSERT INTO roles (name, permissions) VALUES ($1, $2) RETURNING id, name, permissions', [
      data.name,
      data.permissions,
    ]);
    await logActivity(actor.id, 'role.created', data.name);
    return reply.code(201).send(role);
  });

  app.put('/:id', { preHandler: allow('roles', 'edit') }, async (request) => {
    const actor = requireActor(request);
    const id = idParam(request);
    const data = roleSchema.parse(request.body);
    assertCovers(actor, (await findRole(id)).permissions);
    assertCovers(actor, data.permissions);
    const role = await one('UPDATE roles SET name = $2, permissions = $3 WHERE id = $1 RETURNING id, name, permissions', [
      id,
      data.name,
      data.permissions,
    ]);
    await logActivity(actor.id, 'role.updated', data.name);
    return role;
  });

  app.delete('/:id', { preHandler: allow('roles', 'delete') }, async (request) => {
    const actor = requireActor(request);
    const role = await findRole(idParam(request));
    assertCovers(actor, role.permissions);
    if (role.staffCount > 0) throw new HttpError(409, 'Move staff off this role before deleting it');
    await query('DELETE FROM roles WHERE id = $1', [role.id]);
    await logActivity(actor.id, 'role.deleted', role.name);
    return { ok: true };
  });
}
