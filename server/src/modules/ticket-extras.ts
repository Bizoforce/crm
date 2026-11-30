// Following a ticket by private link, and noticing that a colleague has the same ticket open.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { companyProfile } from '../lib/company.js';
import { randomToken, sha256 } from '../lib/crypto.js';
import { one, query, transaction } from '../lib/db.js';
import { HttpError, logActivity } from '../lib/http.js';
import { staffName, text } from '../lib/records.js';
import { announceTicket, requireTicket } from './tickets.js';

const LINK_DAYS = 30;

export function ticketExtraRoutes(app: FastifyInstance) {
  /** Who else has this ticket open. Called every few seconds while it is on screen. */
  app.post('/:id/presence', async (request) => {
    const { actor, ticketId } = await requireTicket(request, 'read');
    await query(
      `INSERT INTO ticket_viewers (ticket_id, staff_id) VALUES ($1, $2) ON CONFLICT (ticket_id, staff_id) DO UPDATE SET seen_at = now()`,
      [ticketId, actor.id],
    );
    return query(
      `SELECT ${staffName('s')} AS name FROM ticket_viewers v JOIN staff s ON s.id = v.staff_id
       WHERE v.ticket_id = $1 AND v.staff_id <> $2 AND v.seen_at > now() - interval '40 seconds' ORDER BY 1`,
      [ticketId, actor.id],
    );
  });

  /** A private link for the requester. Making a new one cancels the old. */
  app.post('/:id/link', async (request) => {
    const { actor, ticketId } = await requireTicket(request, 'work');
    const token = randomToken();
    await query('UPDATE tickets SET view_token_hash = $2, view_expires_at = now() + make_interval(days => $3) WHERE id = $1', [
      ticketId,
      sha256(token),
      LINK_DAYS,
    ]);
    await logActivity(actor.id, 'ticket.link_created', `#${ticketId}`);
    return { path: `/ticket/${token}`, days: LINK_DAYS };
  });
}

export async function publicTicketRoutes(app: FastifyInstance) {
  const find = async (request: FastifyRequest) => {
    const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/).safeParse((request.params as { token: string }).token);
    const ticket =
      token.success &&
      (await one<{ id: number; subject: string; status: string; closed: boolean; requester: string }>(
        `SELECT t.id, t.subject, st.name AS status, st.is_closed AS closed, t.requester_name AS requester
         FROM tickets t JOIN ticket_statuses st ON st.id = t.status_id WHERE t.view_token_hash = $1 AND t.view_expires_at > now()`,
        [sha256(token.data)],
      ));
    if (!ticket) throw new HttpError(404, 'This link is not valid or has expired');
    return ticket;
  };

  // Internal notes, files and staff details are never selected here.
  const shown = async (request: FastifyRequest) => {
    const ticket = await find(request);
    const profile = await companyProfile();
    return {
      ...ticket,
      company: profile.companyName ?? '',
      profile,
      replies: await query(
        `SELECT id, body, kind, author_name AS author, created_at AS "createdAt" FROM ticket_replies
         WHERE ticket_id = $1 AND kind <> 'note' ORDER BY id`,
        [ticket.id],
      ),
    };
  };

  app.get('/:token', { config: { rateLimit: { max: 120, timeWindow: '10 minutes' } } }, shown);

  app.post('/:token', { config: { rateLimit: { max: 10, timeWindow: '10 minutes' } } }, async (request, reply) => {
    const ticket = await find(request);
    const { message } = z.strictObject({ message: text(10_000).min(1) }).parse(request.body);
    await transaction(async (client) => {
      await client.query("INSERT INTO ticket_replies (ticket_id, body, kind, author_name) VALUES ($1, $2, 'requester', $3)", [
        ticket.id,
        message,
        ticket.requester,
      ]);
      await client.query(
        "UPDATE tickets SET status_id = (SELECT id FROM ticket_statuses WHERE role = 'new'), last_reply_at = now(), updated_at = now() WHERE id = $1",
        [ticket.id],
      );
    });
    await announceTicket(ticket.id, 'Requester replied');
    return reply.code(201).send(await shown(request));
  });
}

/** True when this address, or its domain, has been blocked. */
export async function isBlocked(address: string) {
  const value = address.trim().toLowerCase();
  if (!value) return false;
  return !!(await one('SELECT 1 FROM blocked_senders WHERE lower(value) IN ($1, $2)', [value, value.slice(value.indexOf('@'))]));
}
