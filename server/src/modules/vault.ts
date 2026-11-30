// Sign-ins and keys held for a customer. Secrets are encrypted in the database, never listed,
// and every time one is revealed it is written to the activity log.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { one, query } from '../lib/db.js';
import { HttpError, logActivity } from '../lib/http.js';
import { paramId, requireRecord, staffName, text } from '../lib/records.js';
import { decrypt, encrypt } from '../lib/secrets.js';

export function vaultRoutes(app: FastifyInstance) {
  // Reading as well as writing needs the right to edit the customer: viewing alone is not enough.
  const open = (request: FastifyRequest) => requireRecord(request, 'customers', 'edit');
  const list = (customerId: number) =>
    query(
      `SELECT v.id, v.label, v.username, v.note, v.created_at AS "createdAt", ${staffName('s')} AS "addedBy"
       FROM vault_entries v LEFT JOIN staff s ON s.id = v.created_by WHERE v.customer_id = $1 ORDER BY v.label, v.id`,
      [customerId],
    );
  const find = async (customerId: number, entryId: number) => {
    const entry = await one<{ id: number; label: string; secret: string }>(
      'SELECT id, label, secret_enc AS secret FROM vault_entries WHERE id = $1 AND customer_id = $2',
      [entryId, customerId],
    );
    if (!entry) throw new HttpError(404, 'Entry not found');
    return entry;
  };

  app.get('/:id/vault', async (request) => list((await open(request)).recordId));

  app.post('/:id/vault', async (request) => {
    const { actor, recordId } = await open(request);
    const data = z
      .strictObject({ label: text(100).min(1), username: text(200).default(''), secret: z.string().min(1).max(5000), note: text(1000).default('') })
      .parse(request.body);
    await query('INSERT INTO vault_entries (customer_id, label, username, secret_enc, note, created_by) VALUES ($1, $2, $3, $4, $5, $6)', [
      recordId,
      data.label,
      data.username,
      encrypt(data.secret),
      data.note,
      actor.id,
    ]);
    await logActivity(actor.id, 'vault.added', `${data.label} (customer #${recordId})`);
    return list(recordId);
  });

  app.post('/:id/vault/:entryId/reveal', async (request) => {
    const { actor, recordId } = await open(request);
    const entry = await find(recordId, paramId(request, 'entryId'));
    await logActivity(actor.id, 'vault.revealed', `${entry.label} (customer #${recordId})`);
    return { secret: decrypt(entry.secret) };
  });

  app.delete('/:id/vault/:entryId', async (request) => {
    const { actor, recordId } = await open(request);
    const entry = await find(recordId, paramId(request, 'entryId'));
    await query('DELETE FROM vault_entries WHERE id = $1', [entry.id]);
    await logActivity(actor.id, 'vault.deleted', `${entry.label} (customer #${recordId})`);
    return list(recordId);
  });
}
