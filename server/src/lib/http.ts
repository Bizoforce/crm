import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { query } from './db.js';
import { can, type Action, type Actor, type Feature } from './permissions.js';
import type { Tenant } from './tenant.js';

export class HttpError extends Error {
  constructor(
    public statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

declare module 'fastify' {
  interface FastifyRequest {
    tenant: Tenant | null;
    actor: Actor | null;
    sessionHash: string | null;
  }
}

export function requireActor(request: FastifyRequest): Actor {
  if (!request.actor) throw new HttpError(401, 'Sign in to continue');
  return request.actor;
}

export const signedIn = async (request: FastifyRequest) => {
  requireActor(request);
};

export const allow = (feature: Feature, action: Action) => async (request: FastifyRequest) => {
  if (!can(requireActor(request), feature, action)) throw new HttpError(403, 'You do not have permission for this');
};

export const idParam = (request: FastifyRequest) =>
  z.object({ id: z.coerce.number().int().positive().max(2_147_483_647) }).parse(request.params).id;

export const logActivity = (staffId: number | null, action: string, detail = '') =>
  query('INSERT INTO activity_log (staff_id, action, detail) VALUES ($1, $2, $3)', [staffId, action, detail]);
