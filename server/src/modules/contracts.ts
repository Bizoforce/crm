// Contracts, renewals and signing by a private link.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { randomToken, sha256 } from '../lib/crypto.js';
import { one, pool, query, transaction } from '../lib/db.js';
import { allow, HttpError, logActivity, requireActor } from '../lib/http.js';
import { can, type Action, type Actor } from '../lib/permissions.js';
import { bind, canSee, id, insertRow, likeTerm, page, PAGE_SIZE, paramId, queryId, text, updateRow, signatureInput } from '../lib/records.js';
import { notify } from '../lib/notify.js';
import { companyProfile } from '../lib/company.js';
import { amount } from './sales-setup.js';
import { commentRoutesFor, deleteWithFiles, fileRoutesFor } from './attachments.js';
import { mergeFields } from '../lib/merge.js';
import { contractPdf } from '../lib/pdf.js';
import { authorisedSignature } from './branding.js';
import { chosenRecipients, deliver, mailShape, recipientsOf, requireMail } from './sales-mail.js';
import { remindContract } from './sales-reminders.js';
import { mailConnected } from '../lib/mail.js';
import { webOrigin } from '../lib/tenant.js';

const LINK_DAYS = 14;

/** Fills {{customer}} and the like from the contract's own details, before the text is stored. */
async function merged(content: string, contract: { customerId: number; currencyId: number; subject: string; value: string; startDate: string; endDate: string | null }) {
  if (!content.includes('{{')) return content;
  const found = (await one<{ customer: string; address: string; currency: string }>(
    `SELECT company AS customer,
       COALESCE(NULLIF(billing_address, ''), concat_ws(', ', NULLIF(address, ''), NULLIF(city, ''), NULLIF(state, ''), NULLIF(zip, ''), NULLIF(country, ''))) AS address,
       (SELECT code FROM currencies WHERE id = $2) AS currency FROM customers WHERE id = $1`,
    [contract.customerId, contract.currencyId],
  ))!;
  return mergeFields(content, {
    customer: found.customer,
    customerAddress: found.address,
    currency: found.currency,
    subject: contract.subject,
    value: contract.value,
    startDate: contract.startDate,
    endDate: contract.endDate,
  });
}

async function printable(contractId: number) {
  const row = (await one<Omit<Parameters<typeof contractPdf>[0], 'number' | 'authorisedSignature'> & { id: number }>(
    `SELECT x.id, x.subject, c.company AS customer, x.content, x.value::text AS value, k.code AS currency, x.start_date AS "startDate",
       x.end_date AS "endDate", x.status, x.signed_name AS "signedName", company_date(x.signed_at) AS "signedOn",
       x.signed_on_paper AS "signedOnPaper", x.signature_image AS "signatureImage"
     FROM contracts x JOIN customers c ON c.id = x.customer_id JOIN currencies k ON k.id = x.currency_id WHERE x.id = $1`,
    [contractId],
  ))!;
  return { ...row, number: `CON-${String(row.id).padStart(6, '0')}`, authorisedSignature: await authorisedSignature() };
}

const COLUMNS = {
  subject: 'subject',
  customerId: 'customer_id',
  typeId: 'type_id',
  value: 'value',
  currencyId: 'currency_id',
  startDate: 'start_date',
  endDate: 'end_date',
  content: 'content',
  createdBy: 'created_by',
};
const shape = {
  subject: text().min(1),
  customerId: id,
  typeId: id.nullable(),
  value: amount,
  currencyId: id,
  startDate: z.iso.date(),
  endDate: z.iso.date().nullable(),
  content: text(100_000),
};
const createSchema = z.strictObject(shape).partial().required({ subject: true, customerId: true, currencyId: true, startDate: true });
const updateSchema = z.strictObject(shape).partial();

const select = `SELECT x.id, x.subject, x.customer_id AS "customerId", c.company AS customer, x.type_id AS "typeId", t.name AS type,
  x.value::text AS value, x.currency_id AS "currencyId", k.code AS currency, x.start_date AS "startDate", x.end_date AS "endDate",
  x.status, x.signed_name AS "signedName", x.signed_at AS "signedAt",
  (x.status = 'signed' AND x.end_date < company_today()) AS expired
  FROM contracts x JOIN customers c ON c.id = x.customer_id JOIN currencies k ON k.id = x.currency_id
  LEFT JOIN contract_types t ON t.id = x.type_id`;

/** What the signer agrees to. Any change to these changes the fingerprint. */
export const fingerprint = (row: { subject: string; content: string; value: string; startDate: string; endDate: string | null; currencyId: number; customerId: number }) =>
  sha256(JSON.stringify([row.subject, row.content, row.value, row.startDate, row.endDate, row.currencyId, row.customerId]));

/** Signs a contract awaiting signature, provided it still reads as the signer saw it. */
export async function signContract(contractId: number, name: string, seen: string, ip: string, signature = '') {
  await transaction(async (client) => {
    const row = (
      await client.query(
        `SELECT subject, content, value::text AS value, start_date AS "startDate", end_date AS "endDate", currency_id AS "currencyId",
           customer_id AS "customerId", status FROM contracts WHERE id = $1 FOR UPDATE`,
        [contractId],
      )
    ).rows[0];
    if (row.status !== 'sent') throw new HttpError(409, 'This contract has already been signed');
    if (fingerprint(row) !== seen) throw new HttpError(409, 'The contract changed after you opened it. Reload and read it again.');
    await client.query(
      `UPDATE contracts SET status = 'signed', signed_name = $2, signed_at = now(), signed_ip = $3, signed_hash = $4, signature_image = $5 WHERE id = $1`,
      [contractId, name, ip, seen, signature || null],
    );
  });
  await logActivity(null, 'contract.signed', `#${contractId} by ${name}`);
  const owner = await one<{ createdBy: number | null; subject: string }>('SELECT created_by AS "createdBy", subject FROM contracts WHERE id = $1', [contractId]);
  await notify([owner!.createdBy], `${name} signed "${owner!.subject}"`, `/contracts/${contractId}`);
}

export function visible(actor: Actor, params: unknown[]) {
  if (can(actor, 'contracts', 'view')) return 'TRUE';
  if (!can(actor, 'contracts', 'view_own')) throw new HttpError(403, 'You do not have permission for this');
  const me = bind(params, actor.id);
  return `(x.created_by = ${me} OR EXISTS (SELECT 1 FROM customer_admins ca WHERE ca.customer_id = x.customer_id AND ca.staff_id = ${me}))`;
}

async function requireContract(request: FastifyRequest, action: Action | 'read') {
  const actor = requireActor(request);
  if (action !== 'read' && !can(actor, 'contracts', action)) throw new HttpError(403, 'You do not have permission for this');
  const contractId = paramId(request);
  const params: unknown[] = [contractId];
  const found = await one<{ status: string; customerId: number; startDate: string; endDate: string | null }>(
    `SELECT x.status, x.customer_id AS "customerId", x.start_date AS "startDate", x.end_date AS "endDate"
     FROM contracts x WHERE x.id = $1 AND ${visible(actor, params)}`,
    params,
  );
  if (!found) throw new HttpError(404, 'Contract not found');
  return { actor, contractId, ...found };
}

async function detail(contractId: number) {
  const contract = await one(`${select} WHERE x.id = $1`, [contractId]);
  const extra = await one(
    `SELECT content, signature_image AS "signatureImage", signed_ip AS "signedIp", signed_hash AS "signedHash",
       signed_on_paper AS "signedOnPaper", sent_at AS "sentAt",
       (sign_token_hash IS NOT NULL AND sign_expires_at > now()) AS "linkActive" FROM contracts WHERE id = $1`,
    [contractId],
  );
  const renewals = await query(
    'SELECT id, old_end AS "oldEnd", new_end AS "newEnd", renewed_at AS "renewedAt" FROM contract_renewals WHERE contract_id = $1 ORDER BY id DESC',
    [contractId],
  );
  return { ...contract, ...extra, renewals };
}

export async function contractRoutes(app: FastifyInstance) {
  const seen = async (request: FastifyRequest) => {
    const { actor, contractId } = await requireContract(request, 'read');
    return { actor, recordId: contractId };
  };
  fileRoutesFor(app, '/:id', 'contracts', seen);
  commentRoutesFor(app, '/:id', 'contracts', seen);

  app.get('/', async (request) => {
    const filters = z
      .object({ search: text().optional(), customer: queryId.optional(), expiring: z.enum(['true']).optional(), page })
      .parse(request.query);
    const params: unknown[] = [];
    const where = [visible(requireActor(request), params)];
    if (filters.search) where.push(`x.subject ILIKE ${bind(params, likeTerm(filters.search))}`);
    if (filters.customer) where.push(`x.customer_id = ${bind(params, filters.customer)}`);
    if (filters.expiring) where.push("x.status = 'signed' AND x.end_date BETWEEN company_today() AND company_today() + 30");
    const clause = where.join(' AND ');
    const total = (await one<{ total: number }>(`SELECT count(*)::int AS total FROM contracts x WHERE ${clause}`, params))!.total;
    const items = await query(
      `${select} WHERE ${clause} ORDER BY x.id DESC LIMIT ${PAGE_SIZE} OFFSET ${bind(params, (filters.page - 1) * PAGE_SIZE)}`,
      params,
    );
    return { total, page: filters.page, items };
  });

  app.get('/:id', async (request) => detail((await requireContract(request, 'read')).contractId));

  app.post('/', { preHandler: allow('contracts', 'create') }, async (request, reply) => {
    const actor = requireActor(request);
    const data = createSchema.parse(request.body);
    if (!(await canSee(actor, 'customers', data.customerId))) throw new HttpError(400, 'You cannot use that customer');
    if (data.endDate && data.endDate < data.startDate) throw new HttpError(400, 'The end date is before the start date');
    const content = await merged(data.content ?? '', { ...data, value: data.value ?? '0', endDate: data.endDate ?? null });
    const contractId = await insertRow(pool, 'contracts', COLUMNS, { ...data, content, createdBy: actor.id });
    await logActivity(actor.id, 'contract.created', data.subject);
    return reply.code(201).send({ id: contractId });
  });

  app.patch('/:id', async (request) => {
    const current = await requireContract(request, 'edit');
    if (['signed', 'cancelled'].includes(current.status)) throw new HttpError(409, 'A signed or cancelled contract cannot be changed');
    const data = updateSchema.parse(request.body);
    if (data.customerId && data.customerId !== current.customerId && !(await canSee(current.actor, 'customers', data.customerId))) {
      throw new HttpError(400, 'You cannot use that customer');
    }
    const start = data.startDate ?? current.startDate;
    const end = data.endDate === undefined ? current.endDate : data.endDate;
    if (end && end < start) throw new HttpError(400, 'The end date is before the start date');
    if (data.content) {
      const stored = (await one<{ customerId: number; currencyId: number; subject: string; value: string }>(
        'SELECT customer_id AS "customerId", currency_id AS "currencyId", subject, value::text AS value FROM contracts WHERE id = $1',
        [current.contractId],
      ))!;
      data.content = await merged(data.content, {
        customerId: data.customerId ?? stored.customerId,
        currencyId: data.currencyId ?? stored.currencyId,
        subject: data.subject ?? stored.subject,
        value: data.value ?? stored.value,
        startDate: start,
        endDate: end,
      });
    }
    await transaction(async (client) => {
      // Checked again under the lock: the customer may have signed a moment ago.
      const now = (await client.query('SELECT status FROM contracts WHERE id = $1 FOR UPDATE', [current.contractId])).rows[0];
      if (['signed', 'cancelled'].includes(now.status)) throw new HttpError(409, 'A signed or cancelled contract cannot be changed');
      await updateRow(client, 'contracts', COLUMNS, current.contractId, data);
      // A link sent to one customer must not open the contract of another.
      if (data.customerId && data.customerId !== current.customerId) {
        await client.query(`UPDATE contracts SET status = 'draft', sign_token_hash = NULL, sign_expires_at = NULL, sent_at = NULL WHERE id = $1`, [current.contractId]);
      }
    });
    await logActivity(current.actor.id, 'contract.updated', `#${current.contractId}`);
    return detail(current.contractId);
  });

  app.delete('/:id', async (request) => {
    const { actor, contractId, status } = await requireContract(request, 'delete');
    if (status === 'signed') throw new HttpError(409, 'A signed contract is a record and cannot be deleted');
    await deleteWithFiles('contracts', contractId, () => query('DELETE FROM contracts WHERE id = $1', [contractId]));
    await logActivity(actor.id, 'contract.deleted', `#${contractId}`);
    return { ok: true };
  });

  /** Makes a new private signing link. Any earlier link stops working. The link is shown only now. */
  app.post('/:id/sign-link', async (request) => {
    const { actor, contractId, status } = await requireContract(request, 'edit');
    if (['signed', 'cancelled'].includes(status)) throw new HttpError(409, 'This contract cannot be sent for signing');
    const token = randomToken();
    const made = await query(
      `UPDATE contracts SET status = 'sent', sent_at = COALESCE(sent_at, now()), sign_token_hash = $2, sign_expires_at = now() + make_interval(days => $3)
       WHERE id = $1 AND status IN ('draft', 'sent') RETURNING id`,
      [contractId, sha256(token), LINK_DAYS],
    );
    if (!made.length) throw new HttpError(409, 'This contract cannot be sent for signing');
    await logActivity(actor.id, 'contract.link_created', `#${contractId}`);
    return { path: `/sign/${token}`, days: LINK_DAYS };
  });

  const pdfName = (contractId: number) => `CON-${String(contractId).padStart(6, '0')}.pdf`;
  const limited = { config: { rateLimit: { max: 30, timeWindow: '10 minutes' } } };

  app.get('/:id/pdf', async (request, reply) => {
    const { contractId } = await requireContract(request, 'read');
    return reply
      .header('Content-Type', 'application/pdf')
      .header('Content-Disposition', `attachment; filename="${pdfName(contractId)}"`)
      .send(await contractPdf(await printable(contractId)));
  });

  app.get('/:id/email', async (request) => {
    const { contractId, customerId } = await requireContract(request, 'edit');
    const { subject } = (await one<{ subject: string }>('SELECT subject FROM contracts WHERE id = $1', [contractId]))!;
    return { connected: mailConnected(), recipients: await recipientsOf(customerId), subject };
  });

  /**
   * Emails the contract as a PDF. Unless it is already signed, the message carries a new signing
   * link, which replaces any earlier one. Sent at once, so the link is never kept in the queue.
   */
  app.post('/:id/email', limited, async (request) => {
    const { actor, contractId, status, customerId } = await requireContract(request, 'edit');
    const mail = z.strictObject(mailShape()).parse(request.body ?? {});
    if (status === 'cancelled') throw new HttpError(409, 'A cancelled contract is not sent');
    requireMail();
    const { to, names } = await chosenRecipients(customerId, null, mail.contactIds);
    const data = await printable(contractId);
    const company = (await companyProfile()).companyName ?? '';
    const token = status === 'signed' ? '' : randomToken();
    // The link is stored before sending, so it works the moment the message arrives.
    const before = await one<{ status: string; hash: string | null; expires: Date | null; sentAt: Date | null }>(
      'SELECT status, sign_token_hash AS hash, sign_expires_at AS expires, sent_at AS "sentAt" FROM contracts WHERE id = $1',
      [contractId],
    );
    if (token) {
      const claimed = await query(
        `UPDATE contracts SET status = 'sent', sent_at = now(), sign_token_hash = $2, sign_expires_at = now() + make_interval(days => $3)
         WHERE id = $1 AND status IN ('draft', 'sent') RETURNING id`,
        [contractId, sha256(token), LINK_DAYS],
      );
      if (!claimed.length) throw new HttpError(409, 'This contract has just been signed or cancelled');
    }
    try {
      const subject = mail.subject || `${data.subject} from ${company}`;
      const attached = [{ filename: pdfName(contractId), content: await contractPdf(data) }];
      const text = (greeting: string, link: string) =>
        [greeting, mail.message || `The contract "${data.subject}" is attached.`, link, `Thank you,\n${company}`].filter(Boolean).join('\n\n');
      const link = token && `Read and sign it here (this link is private to you and works for ${LINK_DAYS} days):\n${webOrigin()}/sign/${token}`;
      await deliver(to, subject, text(`Hello ${names},`, link), attached);
      // Copies go separately and without the link, which would let their reader sign for the client.
      if (mail.cc.length) await deliver(mail.cc.join(', '), subject, text('Hello,', ''), attached);
    } catch (error) {
      // Nothing went out, so the contract stays as it was and an earlier link keeps working.
      if (token) {
        await query('UPDATE contracts SET status = $2, sign_token_hash = $3, sign_expires_at = $4, sent_at = $5 WHERE id = $1 AND status <> $6', [
          contractId,
          before!.status,
          before!.hash,
          before!.expires,
          before!.sentAt,
          'signed',
        ]);
      }
      throw error;
    }
    await logActivity(actor.id, 'contract.emailed', `#${contractId} to ${[to, ...mail.cc].join(', ')}`);
    return { to };
  });

  app.post('/:id/remind', limited, async (request) => {
    const { actor, contractId } = await requireContract(request, 'edit');
    const result = await remindContract(contractId);
    await logActivity(actor.id, 'contract.reminded', `#${contractId} to ${result.recipient}`);
    return result;
  });

  /** Records a signature made on a printed copy. The signed paper can be added under files. */
  app.post('/:id/signed-on-paper', async (request) => {
    const { actor, contractId } = await requireContract(request, 'edit');
    const { name, signedOn } = z.strictObject({ name: text(200).min(2), signedOn: z.iso.date() }).parse(request.body);
    await transaction(async (client) => {
      const row = (
        await client.query(
          `SELECT subject, content, value::text AS value, start_date AS "startDate", end_date AS "endDate", status,
             currency_id AS "currencyId", customer_id AS "customerId", $2::date > company_today() AS future FROM contracts WHERE id = $1 FOR UPDATE`,
          [contractId, signedOn],
        )
      ).rows[0];
      if (!['draft', 'sent'].includes(row.status)) throw new HttpError(409, 'This contract is already signed or cancelled');
      if (row.future) throw new HttpError(400, 'The signing date is in the future');
      await client.query(
        `UPDATE contracts SET status = 'signed', signed_on_paper = true, signed_name = $2,
           signed_at = ($3::date + time '12:00') AT TIME ZONE company_zone(), signed_hash = $4, sign_token_hash = NULL WHERE id = $1`,
        [contractId, name, signedOn, fingerprint(row)],
      );
    });
    await logActivity(actor.id, 'contract.signed_on_paper', `#${contractId} by ${name}`);
    return detail(contractId);
  });

  /** A new draft starting today, with the same wording, value and length. */
  app.post('/:id/copy', async (request, reply) => {
    const { actor, contractId } = await requireContract(request, 'read');
    if (!can(actor, 'contracts', 'create')) throw new HttpError(403, 'You do not have permission for this');
    const copy = (await one<{ id: number }>(
      `INSERT INTO contracts (subject, customer_id, type_id, value, currency_id, start_date, end_date, content, created_by)
       SELECT subject, customer_id, type_id, value, currency_id, company_today(), company_today() + (end_date - start_date), content, $2
       FROM contracts WHERE id = $1 RETURNING id`,
      [contractId, actor.id],
    ))!;
    await logActivity(actor.id, 'contract.copied', `#${contractId} to #${copy.id}`);
    return reply.code(201).send(copy);
  });

  app.post('/:id/cancel', async (request) => {
    const { actor, contractId } = await requireContract(request, 'edit');
    // A signed contract is a record. Cancelling it would also open the way to deleting it.
    const cancelled = await one("UPDATE contracts SET status = 'cancelled', sign_token_hash = NULL WHERE id = $1 AND status <> 'signed' RETURNING id", [contractId]);
    if (!cancelled) throw new HttpError(409, 'A signed contract cannot be cancelled');
    await logActivity(actor.id, 'contract.cancelled', `#${contractId}`);
    return detail(contractId);
  });

  app.post('/:id/renew', async (request) => {
    const { actor, contractId, status, endDate } = await requireContract(request, 'edit');
    const { newEnd } = z.strictObject({ newEnd: z.iso.date() }).parse(request.body);
    if (status !== 'signed' || !endDate) throw new HttpError(409, 'Only a signed contract with an end date can be renewed');
    if (newEnd <= endDate) throw new HttpError(400, 'The new end date must be later than the current one');
    await transaction(async (client) => {
      await client.query('UPDATE contracts SET end_date = $2 WHERE id = $1', [contractId, newEnd]);
      await client.query('INSERT INTO contract_renewals (contract_id, old_end, new_end, renewed_by) VALUES ($1, $2, $3, $4)', [
        contractId,
        endDate,
        newEnd,
        actor.id,
      ]);
    });
    await logActivity(actor.id, 'contract.renewed', `#${contractId} to ${newEnd}`);
    return detail(contractId);
  });
}

interface Signable {
  id: number;
  subject: string;
  content: string;
  value: string;
  currency: string;
  startDate: string;
  endDate: string | null;
  customer: string;
  company: string | null;
  status: string;
  signedName: string | null;
  currencyId: number;
  customerId: number;
}

/** No sign-in: the long random link is the only key, so every failure looks the same. */
export async function publicContractRoutes(app: FastifyInstance) {
  const limited = { config: { rateLimit: { max: 30, timeWindow: '5 minutes' } } };
  const find = async (request: FastifyRequest) => {
    const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/).safeParse((request.params as { token: string }).token);
    const row =
      token.success &&
      (await one<Signable>(
        `SELECT x.id, x.subject, x.content, x.value::text AS value, k.code AS currency, x.start_date AS "startDate",
           x.end_date AS "endDate", c.company AS customer, (SELECT value FROM settings WHERE key = 'companyName') AS company,
           x.currency_id AS "currencyId", x.customer_id AS "customerId", x.status, x.signed_name AS "signedName"
         FROM contracts x JOIN customers c ON c.id = x.customer_id JOIN currencies k ON k.id = x.currency_id
         WHERE x.sign_token_hash = $1 AND x.sign_expires_at > now() AND x.status IN ('sent', 'signed')`,
        [sha256(token.data)],
      ));
    if (!row) throw new HttpError(404, 'This link is not valid or has expired');
    return row;
  };

  app.get('/:token', limited, async (request) => {
    const { id: _id, ...contract } = await find(request);
    return { ...contract, fingerprint: fingerprint(contract), profile: await companyProfile() };
  });

  app.post('/:token', limited, async (request) => {
    const body = z
      .strictObject({ name: text(200).min(2), agree: z.literal(true), fingerprint: z.string().length(64), signature: signatureInput })
      .parse(request.body);
    const contract = await find(request);
    await signContract(contract.id, body.name, body.fingerprint, request.ip, body.signature);
    return { ok: true };
  });
}
