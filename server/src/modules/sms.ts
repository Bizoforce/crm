// Text messages through Twilio or MSG91.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { one, query } from '../lib/db.js';
import { HttpError, logActivity } from '../lib/http.js';
import { callService, enabledConfig, type Config } from '../lib/integrations.js';
import { paramId, requireRecord, text } from '../lib/records.js';

async function deliver(config: Config, to: string, body: string) {
  if (config.provider === 'msg91') {
    // MSG91 sends an approved template; ours fills its one variable, "message".
    const response = await callService('https://control.msg91.com/api/v5/flow/', {
      method: 'POST',
      headers: { authkey: config.authKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ template_id: config.templateId, recipients: [{ mobiles: to.replace(/^\+/, ''), message: body }] }),
    });
    const result: any = await response.json().catch(() => ({}));
    if (!response.ok || result.type === 'error') throw new HttpError(502, `MSG91 refused: ${String(result.message ?? response.status).slice(0, 200)}`);
    return;
  }
  const response = await callService(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(config.accountSid)}/Messages.json`, {
    method: 'POST',
    headers: { Authorization: `Basic ${Buffer.from(`${config.accountSid}:${config.authToken}`).toString('base64')}` },
    body: new URLSearchParams({ To: to, From: config.from, Body: body }),
  });
  if (!response.ok) {
    const result: any = await response.json().catch(() => ({}));
    throw new HttpError(502, `Twilio refused: ${String(result.message ?? response.status).slice(0, 200)}`);
  }
}

/** Sends and logs one message. With a dedupeKey the same message is never sent twice. */
export async function sendSms(to: string, body: string, dedupeKey: string | null = null) {
  const config = await enabledConfig('sms');
  if (!config) throw new HttpError(409, 'Text messaging is not set up');
  const number = to.replace(/[\s()-]/g, '');
  if (!/^\+?\d{8,15}$/.test(number)) throw new HttpError(400, 'That is not a phone number');
  const row = await one<{ id: number }>(
    "INSERT INTO sms_log (recipient, body, status, dedupe_key) VALUES ($1, $2, 'sending', $3) ON CONFLICT (dedupe_key) DO NOTHING RETURNING id",
    [number, body, dedupeKey],
  );
  if (!row) return false;
  try {
    await deliver(config, number, body);
  } catch (error) {
    await query("UPDATE sms_log SET status = 'failed', error = $2 WHERE id = $1", [row.id, (error as Error).message.slice(0, 300)]);
    throw error;
  }
  await query("UPDATE sms_log SET status = 'sent' WHERE id = $1", [row.id]);
  return true;
}

/** A message typed by a person to one contact. */
export function smsRoutes(app: FastifyInstance) {
  app.post('/:id/contacts/:contactId/sms', { config: { rateLimit: { max: 20, timeWindow: '10 minutes' } } }, async (request) => {
    const { actor, recordId } = await requireRecord(request, 'customers', 'edit');
    const { message } = z.strictObject({ message: text(600).min(1) }).parse(request.body);
    const contact = await one<{ phone: string; name: string }>(
      'SELECT phone, first_name AS name FROM contacts WHERE id = $1 AND customer_id = $2 AND active',
      [paramId(request, 'contactId'), recordId],
    );
    if (!contact?.phone) throw new HttpError(409, 'This contact has no phone number');
    await sendSms(contact.phone, message);
    await logActivity(actor.id, 'sms.sent', `to ${contact.name} (customer #${recordId})`);
    return { ok: true };
  });
}

/** Optional: one text per overdue invoice, to contacts who have not switched reminders off. */
export async function smsOverdue(asOf: string) {
  const config = await enabledConfig('sms');
  if (config?.reminders !== 'yes') return;
  const rows = await query<{ id: number; number: string; phone: string; company: string }>(
    `SELECT d.id, d.full_number AS number, k.phone,
       COALESCE((SELECT value FROM settings WHERE key = 'companyName'), '') AS company
     FROM documents d JOIN contacts k ON k.customer_id = d.customer_id AND k.is_primary AND k.active
     WHERE d.kind = 'invoice' AND d.status = 'sent' AND NOT d.no_reminders AND d.due_date < $1::date AND k.phone <> ''
       AND NOT k.email_opt_out ? 'reminders'
       AND d.total > COALESCE((SELECT sum(p.amount) FROM payments p WHERE p.invoice_id = d.id), 0)
         + COALESCE((SELECT sum(a.amount) FROM credit_applications a WHERE a.invoice_id = d.id), 0)
     LIMIT 200`,
    [asOf],
  );
  const failures: string[] = [];
  for (const row of rows) {
    await sendSms(row.phone, `${row.company}: invoice ${row.number} is overdue. Please arrange payment.`, `overdue:${row.id}`).catch((error: Error) =>
      failures.push(error.message),
    );
  }
  if (failures.length) throw new Error(`${failures.length} texts failed: ${failures[0]}`);
}
