import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { hashPassword } from '../lib/crypto.js';
import { one, query } from '../lib/db.js';
import { allow, HttpError, idParam, logActivity, requireActor } from '../lib/http.js';
import { covers, isSensitive, permissionsSchema, type Actor, type Permissions } from '../lib/permissions.js';
import { passwordSchema } from './auth.js';
import { companyName, queueEmail } from '../lib/mail.js';
import { webOrigin } from '../lib/tenant.js';
import { withSeats } from '../lib/limits.js';

const fields = {
  email: z.email().transform((value) => value.toLowerCase()),
  firstName: z.string().trim().min(1).max(100),
  lastName: z.string().trim().min(1).max(100),
  isAdmin: z.boolean(),
  active: z.boolean(),
  roleId: z.number().int().positive().nullable(),
};
const createSchema = z.object({
  ...fields,
  isAdmin: fields.isAdmin.default(false),
  active: fields.active.default(true),
  roleId: fields.roleId.default(null),
  password: passwordSchema,
});
const updateSchema = z.object({ ...fields, password: passwordSchema }).partial();

// Column names come only from this list, never from the request.
const COLUMNS = {
  email: 'email',
  firstName: 'first_name',
  lastName: 'last_name',
  isAdmin: 'is_admin',
  active: 'active',
  roleId: 'role_id',
  passwordHash: 'password_hash',
} as const;

const columnsFor = (data: Record<string, unknown>) =>
  Object.entries(COLUMNS)
    .filter(([key]) => data[key] !== undefined)
    .map(([key, column]) => ({ column, value: data[key] }));

// Leaves out the password hash and two-factor secret.
const publicStaff = `SELECT s.id, s.email, s.first_name AS "firstName", s.last_name AS "lastName", s.is_admin AS "isAdmin",
  s.active, s.role_id AS "roleId", s.totp_enabled AS "totpEnabled", s.created_at AS "createdAt", s.permissions AS "ownPermissions",
  s.phone, s.last_login_at AS "lastLoginAt",
  CASE WHEN r.id IS NULL THEN NULL ELSE json_build_object('name', r.name) END AS role
  FROM staff s LEFT JOIN roles r ON r.id = s.role_id`;

const findStaff = async (id: number) => (await one(`${publicStaff} WHERE s.id = $1`, [id]))!;

/** A non-admin may only hand out a role whose permissions they hold themselves. */
export async function assertCanAssignRole(actor: Actor, roleId: number | null | undefined) {
  if (!roleId) return;
  const role = await one<{ permissions: Permissions }>('SELECT permissions FROM roles WHERE id = $1', [roleId]);
  if (!role) throw new HttpError(400, 'Role not found');
  if (!covers(actor, role.permissions)) throw new HttpError(403, 'That role has more access than you do');
  if (!actor.isAdmin && isSensitive(role.permissions)) {
    throw new HttpError(403, 'Only an administrator can give salary or HR editing access');
  }
}

export async function staffRoutes(app: FastifyInstance) {
  app.get('/', { preHandler: allow('staff', 'view') }, () => query(`${publicStaff} ORDER BY s.id`));

  app.post('/', { preHandler: allow('staff', 'create') }, async (request, reply) => {
    const actor = requireActor(request);
    const { password, ...data } = createSchema.parse(request.body);
    if (data.isAdmin && !actor.isAdmin) throw new HttpError(403, 'Only an administrator can create administrators');
    await assertCanAssignRole(actor, data.roleId);

    const columns = columnsFor({ ...data, passwordHash: await hashPassword(password) });
    const created = await withSeats(data.active ? 1 : 0, () =>
      one<{ id: number }>(
        `INSERT INTO staff (${columns.map((item) => item.column).join(', ')})
         VALUES (${columns.map((_, index) => `$${index + 1}`).join(', ')}) RETURNING id`,
        columns.map((item) => item.value),
      ),
    );
    await logActivity(actor.id, 'staff.created', data.email);
    // Tells them where to sign in. The password is never sent, nor any sign-in link.
    if (data.active) {
      await queueEmail('staff_welcome', data.email, {
        name: data.firstName,
        email: data.email,
        company: await companyName(),
        url: `${webOrigin()}/login`,
      });
    }
    return reply.code(201).send(await findStaff(created!.id));
  });

  /** Gives one person their own set of permissions, or (null) returns them to their role's. */
  app.put('/:id/permissions', { preHandler: allow('staff', 'edit') }, async (request) => {
    const actor = requireActor(request);
    const id = idParam(request);
    const { permissions } = z.strictObject({ permissions: permissionsSchema.nullable() }).parse(request.body);
    const target = await one<{ isAdmin: boolean; now: Permissions | null; fromRole: Permissions | null; email: string }>(
      `SELECT s.is_admin AS "isAdmin", s.email, COALESCE(s.permissions, r.permissions) AS now, r.permissions AS "fromRole"
       FROM staff s LEFT JOIN roles r ON r.id = s.role_id WHERE s.id = $1`,
      [id],
    );
    if (!target) throw new HttpError(404, 'Staff member not found');
    if (target.isAdmin) throw new HttpError(400, 'Administrators already have every permission');
    if (id === actor.id) throw new HttpError(400, 'You cannot change your own permissions');
    // Both what they have and what they would get must be within the editor's own access.
    const next = (permissions ?? target.fromRole ?? {}) as Permissions;
    if (!covers(actor, target.now ?? {}) || !covers(actor, next)) throw new HttpError(403, 'That is more access than you have');
    if (!actor.isAdmin && (isSensitive(next) || isSensitive(target.now))) {
      throw new HttpError(403, 'Only an administrator can change salary or HR editing access');
    }
    await query('UPDATE staff SET permissions = $2 WHERE id = $1', [id, permissions]);
    await logActivity(actor.id, 'staff.permissions', target.email);
    return findStaff(id);
  });

  app.patch('/:id', { preHandler: allow('staff', 'edit') }, async (request) => {
    const actor = requireActor(request);
    const id = idParam(request);
    const { password, ...data } = updateSchema.parse(request.body);
    const target = await one<{ isAdmin: boolean; email: string; active: boolean; roleId: number | null; permissions: Permissions | null }>(
      `SELECT s.is_admin AS "isAdmin", s.email, s.active, s.role_id AS "roleId", COALESCE(s.permissions, r.permissions) AS permissions
       FROM staff s LEFT JOIN roles r ON r.id = s.role_id WHERE s.id = $1`,
      [id],
    );
    if (!target) throw new HttpError(404, 'Staff member not found');

    if (!actor.isAdmin) {
      if (target.isAdmin || data.isAdmin) throw new HttpError(403, 'Only an administrator can change administrators');
      // Otherwise resetting a stronger account's password would take it over.
      if (!covers(actor, target.permissions ?? {})) throw new HttpError(403, 'That account has more access than you do');
      if (data.roleId !== undefined && data.roleId !== target.roleId) await assertCanAssignRole(actor, data.roleId);
      // Whoever can set these can sign in as the person, and so read their pay and documents.
      const takesOver = !!password || (data.email !== undefined && data.email !== target.email.toLowerCase()) || (data.active === true && !target.active);
      if (id !== actor.id && takesOver) {
        throw new HttpError(403, 'Only an administrator can change another person\u2019s password or email, or reactivate them');
      }
    }
    if (id === actor.id && (data.active === false || data.isAdmin === false)) {
      throw new HttpError(400, 'You cannot deactivate or demote your own account');
    }

    const columns = columnsFor({ ...data, ...(password ? { passwordHash: await hashPassword(password) } : {}) });
    if (columns.length > 0) {
      await withSeats(data.active === true && !target.active ? 1 : 0, () =>
        query(`UPDATE staff SET ${columns.map((item, index) => `${item.column} = $${index + 2}`).join(', ')} WHERE id = $1`, [
          id,
          ...columns.map((item) => item.value),
        ]),
      );
    }
    if (password || data.active === false) await query('DELETE FROM sessions WHERE staff_id = $1', [id]);
    const staff = await findStaff(id);
    await logActivity(actor.id, 'staff.updated', staff.email);
    return staff;
  });
}
