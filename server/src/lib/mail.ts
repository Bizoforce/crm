// Email is written to a queue first. No mail service is connected yet, so messages are
// held. Connecting one means supplying a Transport with setTransport().
import { one, query } from './db.js';
import { tenantKey, webOrigin } from './tenant.js';

export type Attachment = { filename: string; content: Buffer };
export type Transport = (message: { to: string; subject: string; body: string; attachments?: Attachment[]; cc?: string[] }) => Promise<void>;

// One for each company: a company's messages must never leave through another's mailbox.
const transports = new Map<string, Transport>();
export function setTransport(next: Transport | null) {
  if (next) transports.set(tenantKey(), next);
  else transports.delete(tenantKey());
}
const transportNow = () => transports.get(tenantKey()) ?? null;
export const mailConnected = () => transportNow() !== null;

/** Sends at once without keeping a copy, for messages holding a sign-in link. */
export async function sendUnqueued(to: string, subject: string, body: string, attachments?: Attachment[], cc?: string[]) {
  const transport = transportNow();
  if (!transport) throw new Error('Email is not set up');
  await transport({ to, subject, body, attachments, cc });
}

export const render = (template: string, values: Record<string, string | number>) =>
  template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => String(Object.hasOwn(values, key) ? values[key] : ''));

export const portalUrl = () => `${webOrigin()}/portal`;

export async function companyName() {
  return (await one<{ value: string }>("SELECT value FROM settings WHERE key = 'companyName'"))?.value ?? '';
}

// Templates a contact may switch off, and under which choice. Anything not listed always goes.
const OPTIONAL: Record<string, 'documents' | 'reminders' | 'tickets'> = {
  document: 'documents',
  invoice_overdue: 'reminders',
  estimate_expiring: 'reminders',
  payment_receipt: 'documents',
  invoice_due_soon: 'reminders',
  proposal_expiring: 'reminders',
  contract_expiring: 'reminders',
  contract_unsigned: 'reminders',
  survey: 'reminders',
  ticket_reply: 'tickets',
};

/**
 * Queues a message from a template. Returns false when there is nobody to send to, the
 * template is switched off, or the same message (dedupeKey) was already queued.
 * Never put sign-in or private-view links in a message: the queue keeps its text.
 */
export async function queueEmail(template: string, to: string, values: Record<string, string | number>, dedupeKey: string | null = null) {
  if (!/^[^\s@]+@[^\s@]+$/.test(to)) return false;
  const found = await one<{ subject: string; body: string }>('SELECT subject, body FROM email_templates WHERE key = $1 AND enabled', [template]);
  if (!found) return false;
  // A contact who asked not to receive this kind of email does not get it.
  const kind = OPTIONAL[template];
  if (kind && (await one('SELECT 1 FROM contacts WHERE lower(email) = lower($1) AND email_opt_out ? $2', [to, kind]))) return false;
  const row = await one(
    `INSERT INTO email_queue (recipient, subject, body, template, status, dedupe_key) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (dedupe_key) DO NOTHING RETURNING id`,
    [
      to,
      // A line break in a subject could add mail headers.
      render(found.subject, values).replace(/[\r\n]+/g, ' ').slice(0, 300),
      render(found.body, values),
      template,
      mailConnected() ? 'queued' : 'held',
      dedupeKey,
    ],
  );
  return !!row;
}

/** Sends what is queued. A message is claimed first, so two workers never send it twice. */
export async function deliverQueued(limit = 20) {
  const transport = transportNow();
  if (!transport) return 0;
  const claimed = await query<{ id: number; recipient: string; subject: string; body: string; attempts: number }>(
    `UPDATE email_queue SET status = 'sending', attempts = attempts + 1
     WHERE id IN (SELECT id FROM email_queue WHERE status = 'queued' ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED)
     RETURNING id, recipient, subject, body, attempts`,
    [limit],
  );
  let sent = 0;
  for (const message of claimed) {
    try {
      await transport({ to: message.recipient, subject: message.subject, body: message.body });
      await query("UPDATE email_queue SET status = 'sent', sent_at = now(), error = '' WHERE id = $1", [message.id]);
      sent++;
    } catch (error) {
      await query('UPDATE email_queue SET status = $2, error = $3 WHERE id = $1', [
        message.id,
        message.attempts >= 3 ? 'failed' : 'queued',
        (error as Error).message.slice(0, 300),
      ]);
    }
  }
  return sent;
}
