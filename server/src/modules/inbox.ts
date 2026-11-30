// Incoming email: a reply goes onto its ticket; anything new becomes a ticket or a lead.
// Sender addresses can be forged, so nothing here is linked to a customer account.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { randomToken, sha256 } from '../lib/crypto.js';
import { one, query, transaction } from '../lib/db.js';
import { HttpError } from '../lib/http.js';
import { readIntegration, type Config } from '../lib/integrations.js';
import { notify } from '../lib/notify.js';
import { accessTokens, PROVIDERS, readMailSettings } from '../lib/smtp.js';
import { assertStorageRoom, removeUpload, uploadDir } from './files.js';
import { mailTarget } from '../lib/netguard.js';
import { isBlocked } from './ticket-extras.js';
import { announceTicket } from './tickets.js';
import { tenantKey } from '../lib/tenant.js';

export interface Incoming {
  messageId: string;
  from: string;
  name: string;
  subject: string;
  text: string;
  /** Header names in lower case. */
  headers: Record<string, string>;
  attachments: { name: string; content: Buffer }[];
}

const MAX_FILES = 5;
const MAX_SIZE = 10 * 1024 * 1024;

/** Auto-replies and bulk mail are never answered into the system, or two machines would talk forever. */
function isAutomatic(mail: Incoming) {
  const auto = mail.headers['auto-submitted'];
  return (
    (auto !== undefined && auto.toLowerCase() !== 'no') ||
    /bulk|list|junk|auto_reply/i.test(mail.headers.precedence ?? '') ||
    mail.headers['list-id'] !== undefined ||
    mail.headers['x-autoreply'] !== undefined ||
    /^(mailer-daemon|postmaster|no-?reply|do-?not-?reply)@/i.test(mail.from)
  );
}

async function saveFiles(files: Incoming['attachments']) {
  const saved: { name: string; storedName: string; size: number }[] = [];
  await assertStorageRoom();
  await mkdir(uploadDir(), { recursive: true });
  for (const file of files.filter((item) => item.content.length <= MAX_SIZE).slice(0, MAX_FILES)) {
    const storedName = randomToken();
    await writeFile(path.join(uploadDir(), storedName), file.content);
    saved.push({ name: path.basename(file.name || 'attachment').slice(0, 255), storedName, size: file.content.length });
  }
  return saved;
}

const record = (mail: Incoming, outcome: string, href = '') =>
  query('UPDATE inbound_messages SET outcome = $2, href = $3 WHERE message_id = $1', [mail.messageId, outcome, href]);

// The database refuses NUL characters and very long index keys, and either would otherwise
// make a message fail for ever.
const plain = (value: string) => value.replace(/\u0000/g, '');
function clean(mail: Incoming): Incoming {
  const id = plain(mail.messageId);
  return {
    ...mail,
    messageId: id.length > 500 ? `sha256-${sha256(id)}` : id,
    from: plain(mail.from).slice(0, 300),
    name: plain(mail.name),
    subject: plain(mail.subject),
    text: plain(mail.text),
    attachments: mail.attachments.map((file) => ({ ...file, name: plain(file.name) })),
  };
}

const removeAll = (files: { storedName: string }[]) => Promise.all(files.map((file) => removeUpload(file.storedName)));

/** Handles one message once. Returns what was done with it. */
export async function processInbound(raw: Incoming, config: Config) {
  const mail = clean(raw);
  // Claiming the id first makes a second run, or a second server, skip it.
  const claimed = await one<{ attempts: number }>(
    `INSERT INTO inbound_messages (message_id, from_address, subject, outcome) VALUES ($1, $2, $3, 'processing')
     ON CONFLICT (message_id) DO UPDATE SET outcome = 'processing', attempts = inbound_messages.attempts + 1
     WHERE inbound_messages.outcome LIKE 'failed:%'
     RETURNING attempts`,
    [mail.messageId, mail.from.slice(0, 300), mail.subject.slice(0, 300)],
  );
  if (!claimed) return 'duplicate';

  const own = (await readMailSettings())?.fromEmail ?? '';
  const skip = !mail.from.includes('@')
    ? 'no sender'
    : isAutomatic(mail)
      ? 'automatic message'
      : [own, config.username ?? ''].some((address) => address && address.toLowerCase() === mail.from.toLowerCase())
        ? 'our own address'
        : (await isBlocked(mail.from))
          ? 'blocked sender'
          : '';
  if (skip) {
    await record(mail, `ignored: ${skip}`);
    return 'ignored';
  }

  let files: Awaited<ReturnType<typeof saveFiles>> = [];
  try {
    const body = mail.text.trim().slice(0, 20_000) || '(no text)';
    const name = (mail.name || mail.from).slice(0, 200);
    const subject = (mail.subject.trim() || '(no subject)').slice(0, 200);

    const number = Number(mail.subject.match(/\[#(\d{1,9})\]/)?.[1] ?? 0);
    // Only the ticket's own requester may add to it, whatever number the subject carries.
    const ticket = number
      ? await one<{ id: number }>('SELECT id FROM tickets WHERE id = $1 AND lower(requester_email) = lower($2)', [number, mail.from])
      : undefined;

    if (ticket || config.deliverAs !== 'leads') {
      files = await saveFiles(mail.attachments);
      const ticketId = await transaction(async (client) => {
        let id = ticket?.id;
        if (!id) {
          id = (
            await client.query<{ id: number }>(
              `INSERT INTO tickets (subject, department_id, status_id, requester_name, requester_email)
               VALUES ($1, $2, (SELECT id FROM ticket_statuses WHERE role = 'new'), $3, $4) RETURNING id`,
              [subject, Number(config.departmentId), name, mail.from],
            )
          ).rows[0].id;
        } else {
          await client.query(
            "UPDATE tickets SET status_id = (SELECT id FROM ticket_statuses WHERE role = 'new'), last_reply_at = now(), updated_at = now() WHERE id = $1",
            [id],
          );
        }
        const reply = await client.query<{ id: number }>(
          "INSERT INTO ticket_replies (ticket_id, body, kind, author_name) VALUES ($1, $2, 'requester', $3) RETURNING id",
          [id, body, name],
        );
        for (const file of files) {
          await client.query('INSERT INTO ticket_files (reply_id, name, stored_name) VALUES ($1, $2, $3)', [reply.rows[0].id, file.name, file.storedName]);
        }
        return id;
      });
      await announceTicket(ticketId, ticket ? 'Reply by email' : 'New ticket by email');
      await record(mail, ticket ? 'added to ticket' : 'new ticket', `/tickets/${ticketId}`);
      return ticket ? 'reply' : 'ticket';
    }

    const known = await one<{ id: number }>('SELECT id FROM leads WHERE lower(email) = lower($1) ORDER BY id DESC LIMIT 1', [mail.from]);
    files = await saveFiles(mail.attachments);
    const leadId = await transaction(async (client) => {
      let id = known?.id;
      if (!id) {
        id = (
          await client.query<{ id: number }>(
            `INSERT INTO leads (name, email, description, status_id) VALUES ($1, $2, $3, (SELECT id FROM lead_statuses ORDER BY position, id LIMIT 1)) RETURNING id`,
            [name, mail.from, `${subject}\n\n${body}`.slice(0, 5000)],
          )
        ).rows[0].id;
        await client.query('INSERT INTO lead_events (lead_id, detail) VALUES ($1, $2)', [id, 'Received by email']);
      } else {
        await client.query('INSERT INTO notes (lead_id, body) VALUES ($1, $2)', [id, `Email: ${subject}\n\n${body}`.slice(0, 5000)]);
      }
      for (const file of files) {
        await client.query('INSERT INTO attachments (lead_id, name, stored_name, size) VALUES ($1, $2, $3, $4)', [id, file.name, file.storedName, file.size]);
      }
      return id;
    });
    const admins = await query<{ id: number }>('SELECT id FROM staff WHERE is_admin AND active');
    await notify(admins.map((row) => row.id), `Email from ${name}`, `/leads/${leadId}`);
    await record(mail, known ? 'added to lead' : 'new lead', `/leads/${leadId}`);
    return 'lead';
  } catch (error) {
    await removeAll(files);
    // After five tries it is given up, so it cannot hold back newer mail. The log keeps the reason.
    const gaveUp = claimed.attempts >= 5;
    await record(mail, `${gaveUp ? 'gave up' : 'failed'}: ${(error as Error).message.slice(0, 200)}`);
    if (gaveUp) return 'ignored';
    throw error;
  }
}

async function connect(config: Config) {
  let auth: { user: string; pass?: string; accessToken?: string };
  let host = config.host;
  if (config.auth === 'sending') {
    // The sign-in already used for sending also covers reading, once the person has agreed to that.
    const settings = await readMailSettings();
    if (!settings || settings.authMethod === 'password') throw new HttpError(409, 'Sign in with Microsoft or Google under Email first');
    host ||= settings.authMethod === 'microsoft' ? 'outlook.office365.com' : 'imap.gmail.com';
    auth = { user: settings.username, accessToken: await accessTokens(settings)() };
  } else auth = { user: config.username, pass: config.password };
  const port = Number(config.port || 993);
  const target = await mailTarget(host, port);
  const client = new ImapFlow({ host: target.host, servername: target.servername, port, secure: true, auth, logger: false });
  // A connection that fails later reports it as an event; unheard, that would stop the whole server.
  client.on('error', (error: Error) => console.error(`Mail reader connection failed: ${error.message}`));
  try {
    await client.connect();
  } catch (error) {
    const said = (error as { responseText?: string }).responseText ?? (error as Error).message;
    throw new HttpError(502, `The mailbox refused the connection: ${said.slice(0, 200)}`);
  }
  return client;
}

export async function testInbox(config: Config) {
  const client = await connect(config);
  try {
    await client.mailboxOpen('INBOX', { readOnly: true });
  } finally {
    await client.logout().catch(() => {});
  }
}

const running = new Set<string>();

/** Reads unread mail, at most 50 at a time, and marks what it handled as read. */
export async function checkInbox() {
  const found = await readIntegration('inbox');
  const company = tenantKey();
  if (!found?.enabled || running.has(company)) return { handled: 0 };
  running.add(company);
  let handled = 0;
  const problems: string[] = [];
  try {
    const client = await connect(found.config);
    try {
      const lock = await client.getMailboxLock('INBOX');
      try {
        const unread = (await client.search({ seen: false }, { uid: true })) || [];
        for (const uid of unread.slice(0, 50)) {
          const message = await client.fetchOne(String(uid), { source: { maxLength: 15 * 1024 * 1024 } }, { uid: true });
          if (!message || !message.source) continue;
          const parsed = await simpleParser(message.source).catch((error: Error) => {
            problems.push(`unreadable message: ${error.message}`);
            return null;
          });
          // A message that cannot even be read would never succeed: mark it read and move on.
          if (!parsed) {
            await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true });
            continue;
          }
          const sender = parsed.from?.value[0];
          const done = await processInbound(
            {
              messageId: parsed.messageId ?? `uid-${uid}-${parsed.date?.toISOString() ?? ''}`,
              from: sender?.address ?? '',
              name: sender?.name ?? '',
              subject: parsed.subject ?? '',
              text: parsed.text ?? '',
              headers: {
                ...Object.fromEntries([...parsed.headers].map(([key, value]) => [key, typeof value === 'string' ? value : ''])),
                // The parser gathers every List-* header under "list".
                ...(parsed.headers.has('list') ? { 'list-id': 'yes' } : {}),
              },
              attachments: parsed.attachments.map((file) => ({ name: file.filename ?? '', content: file.content })),
            },
            found.config,
            // A message that fails stays unread to be tried again, and stops no other.
          ).catch((error: Error) => {
            problems.push(error.message);
            return 'failed';
          });
          if (done === 'failed') continue;
          await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true });
          handled++;
        }
      } finally {
        lock.release();
      }
    } finally {
      await client.logout().catch(() => {});
    }
  } finally {
    running.delete(company);
  }
  if (problems.length) throw new HttpError(502, `${problems.length} message(s) could not be processed and were left unread: ${problems[0].slice(0, 200)}`);
  return { handled };
}

export const microsoftReadScope = `${PROVIDERS.microsoft.scope} https://outlook.office.com/IMAP.AccessAsUser.All`;
