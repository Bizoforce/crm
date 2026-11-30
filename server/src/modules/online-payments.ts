// Paying an invoice through a gateway: setting gateways up, sending the customer there,
// and putting the money on the invoice once the gateway confirms it.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { companyToday } from '../lib/company.js';
import { randomToken, sha256 } from '../lib/crypto.js';
import { one, pool, query, transaction } from '../lib/db.js';
import { GATEWAYS, PROVIDERS, type Checkout, type Config, type Mode, type Provider } from '../lib/gateways.js';
import { allow, HttpError, logActivity, requireActor } from '../lib/http.js';
import { toUnits } from '../lib/money.js';
import { notify } from '../lib/notify.js';
import { paramId } from '../lib/records.js';
import { decrypt, encrypt } from '../lib/secrets.js';
import { recordPayment } from './sales.js';
import { paymentRecorded } from './sales-mail.js';
import { visible as visibleDocuments } from './sales.js';
import { webOrigin } from '../lib/tenant.js';

const providerSchema = z.enum(PROVIDERS as [Provider, ...Provider[]]);

interface Stored {
  provider: Provider;
  enabled: boolean;
  mode: Mode;
  config: string;
}
const stored = (provider: Provider) =>
  one<Stored>('SELECT provider, enabled, mode, config_enc AS config FROM payment_gateways WHERE provider = $1', [provider]);
const keysOf = (row: Stored): Config => JSON.parse(decrypt(row.config));

/** The gateways a customer may choose for this currency, recommended first. */
export async function availableProviders(currency: string) {
  const on = new Set((await query<{ provider: string }>('SELECT provider FROM payment_gateways WHERE enabled')).map((row) => row.provider));
  return PROVIDERS.filter((key) => on.has(key) && GATEWAYS[key].supports(currency)).map((key) => ({
    key,
    label: GATEWAYS[key].label,
    recommended: !!(GATEWAYS[key] as { recommended?: boolean }).recommended,
    needsPhone: !!(GATEWAYS[key] as { needsPhone?: boolean }).needsPhone,
  }));
}

const invoiceFor = (invoiceId: number) =>
  one<{ status: string; currency: string; number: string; balance: string; createdBy: number | null; customerId: number | null }>(
    `SELECT d.status, d.customer_id AS "customerId", c.code AS currency, d.full_number AS number, d.created_by AS "createdBy",
       (d.total - COALESCE((SELECT sum(p.amount) FROM payments p WHERE p.invoice_id = d.id), 0)
         - COALESCE((SELECT sum(a.amount) FROM credit_applications a WHERE a.invoice_id = d.id), 0))::numeric(15,2)::text AS balance
     FROM documents d JOIN currencies c ON c.id = d.currency_id WHERE d.id = $1 AND d.kind = 'invoice'`,
    [invoiceId],
  );

export const payInput = z.strictObject({
  provider: providerSchema,
  phone: z.union([z.literal(''), z.string().regex(/^\+?\d{8,15}$/, 'Enter a phone number, digits only')]).default(''),
});

/**
 * Sends the payer to a gateway for the invoice's whole balance. The amount is worked out
 * here and never taken from the browser. The caller has already checked who may see it.
 */
export async function startPayment(invoiceId: number, input: z.infer<typeof payInput>, payer: { name: string; email: string }) {
  const invoice = await invoiceFor(invoiceId);
  if (!invoice || invoice.status !== 'sent' || toUnits(invoice.balance, 2) <= 0n) throw new HttpError(409, 'This invoice cannot be paid online');
  const gateway = GATEWAYS[input.provider];
  const row = await stored(input.provider);
  if (!row?.enabled || !gateway.supports(invoice.currency)) throw new HttpError(409, 'That way of paying is not available for this invoice');
  if ('needsPhone' in gateway && gateway.needsPhone && !input.phone) throw new HttpError(400, `${gateway.label} needs a phone number`);

  // Pressing the button again within a few minutes reuses the same page instead of opening a second order.
  const open = await one<{ checkout: Checkout }>(
    `SELECT checkout FROM payment_attempts WHERE invoice_id = $1 AND provider = $2 AND mode = $3 AND amount = $4 AND currency = $5 AND customer_id IS NOT DISTINCT FROM $6
       AND status = 'pending' AND checkout IS NOT NULL AND created_at > now() - interval '15 minutes' ORDER BY id DESC LIMIT 1`,
    [invoiceId, input.provider, row.mode, invoice.balance, invoice.currency, invoice.customerId],
  );
  if (open) return open.checkout;

  const token = randomToken();
  const reference = `crm${Date.now().toString(36)}${sha256(token).slice(0, 10)}`;
  const attempt = (await one<{ id: number }>(
    `INSERT INTO payment_attempts (invoice_id, provider, mode, amount, currency, token_hash, reference, customer_id, config_enc)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [invoiceId, input.provider, row.mode, invoice.balance, invoice.currency, sha256(token), reference, invoice.customerId, row.config],
  ))!;
  try {
    const started = await gateway.start(keysOf(row), row.mode, {
      reference,
      minor: toUnits(invoice.balance, 2),
      currency: invoice.currency,
      description: `Invoice ${invoice.number}`,
      returnUrl: `${webOrigin()}/pay/return?attempt=${token}`,
      postReturnUrl: `${webOrigin()}/api/public/payments/return?attempt=${token}`,
      name: payer.name || 'Customer',
      email: payer.email,
      phone: input.phone,
    });
    await query('UPDATE payment_attempts SET gateway_id = $2, checkout = $3 WHERE id = $1', [attempt.id, started.gatewayId, JSON.stringify(started.checkout)]);
    return started.checkout;
  } catch (error) {
    await query("UPDATE payment_attempts SET status = 'failed', note = $2 WHERE id = $1", [attempt.id, (error as Error).message.slice(0, 300)]);
    throw error;
  }
}

interface Attempt {
  id: number;
  invoiceId: number;
  provider: Provider;
  mode: Mode;
  amount: string;
  currency: string;
  gatewayId: string | null;
  status: string;
  customerId: number | null;
  config: string | null;
}
const ATTEMPT = `SELECT id, invoice_id AS "invoiceId", provider, mode, amount::text AS amount, currency, gateway_id AS "gatewayId", status, customer_id AS "customerId", config_enc AS config FROM payment_attempts`;

/**
 * Asks the gateway what happened and records the money, once. Safe to call any number of
 * times, from the customer's return and from the timer.
 */
export async function confirmAttempt(attemptId: number): Promise<string> {
  // One check at a time per invoice, so two checkouts cannot both be collected for one debt.
  // The lock is only tried: whoever does not get it is told to look again.
  const lock = await pool.connect();
  try {
    const target = (await lock.query('SELECT invoice_id FROM payment_attempts WHERE id = $1', [attemptId])).rows[0];
    const got = (await lock.query('SELECT pg_try_advisory_lock(7001, $1) AS ok', [target.invoice_id])).rows[0].ok;
    if (!got) return (await one<Attempt>(`${ATTEMPT} WHERE id = $1`, [attemptId]))!.status;
    try {
      return await checkAttempt(attemptId);
    } finally {
      await lock.query('SELECT pg_advisory_unlock(7001, $1)', [target.invoice_id]);
    }
  } finally {
    lock.release();
  }
}

async function checkAttempt(attemptId: number): Promise<string> {
  const attempt = (await one<Attempt>(`${ATTEMPT} WHERE id = $1`, [attemptId]))!;
  if (attempt.status !== 'pending' || !attempt.gatewayId) return attempt.status;
  await query('UPDATE payment_attempts SET last_checked_at = now() WHERE id = $1', [attemptId]);
  // The keys the order was made with, so changing or removing a gateway does not strand it.
  let keys: Config;
  if (attempt.config) keys = JSON.parse(decrypt(attempt.config));
  else {
    const row = await stored(attempt.provider);
    if (!row || row.mode !== attempt.mode) return 'pending';
    keys = keysOf(row);
  }

  const invoice = (await invoiceFor(attempt.invoiceId))!;
  // Still the same debt: same customer, same currency, still unpaid.
  const sameDebt = invoice.currency === attempt.currency && (attempt.customerId === null || invoice.customerId === attempt.customerId);
  const stillOwed = sameDebt && invoice.status === 'sent' && toUnits(invoice.balance, 2) >= toUnits(attempt.amount, 2);
  const result = await GATEWAYS[attempt.provider].check(keys, attempt.mode, attempt.gatewayId, stillOwed);
  if (!result.paid) return 'pending';
  const paidOn = await companyToday();

  const label = GATEWAYS[attempt.provider].label;
  let paymentId = 0;
  const outcome = await transaction(async (client) => {
    // The lock stops the return page and the timer both recording the same money.
    const current = (await client.query('SELECT status FROM payment_attempts WHERE id = $1 FOR UPDATE', [attemptId])).rows[0];
    if (current.status !== 'pending') return { status: current.status as string, changed: false };

    // Test cards cost nothing, so on the live system a test payment never settles a real invoice.
    if (attempt.mode === 'test' && process.env.NODE_ENV === 'production') {
      await client.query(
        "UPDATE payment_attempts SET status = 'test', note = 'Test mode: nothing was recorded', payment_ref = $2, paid_at = now() WHERE id = $1",
        [attemptId, result.paymentRef ?? ''],
      );
      return { status: 'test', changed: false };
    }
    let problem = '';
    if (!sameDebt) {
      problem = 'The invoice changed customer or currency after the payment was started';
    } else if (result.minor !== toUnits(attempt.amount, 2) || result.currency?.toUpperCase() !== attempt.currency) {
      problem = 'The gateway reports a different amount or currency';
    } else {
      await client.query('SAVEPOINT money');
      try {
        const test = attempt.mode === 'test' ? ' (test mode)' : '';
        paymentId = await recordPayment(
          client,
          attempt.invoiceId,
          { amount: attempt.amount, paidOn, mode: `${label}${test}`, reference: result.paymentRef ?? '' },
          null,
        );
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        await client.query('ROLLBACK TO SAVEPOINT money');
        problem = error.message;
      }
    }
    const status = problem ? 'review' : 'paid';
    await client.query('UPDATE payment_attempts SET status = $2, note = $3, payment_ref = $4, paid_at = now() WHERE id = $1', [
      attemptId,
      status,
      problem,
      result.paymentRef ?? '',
    ]);
    return { status, changed: true };
  });

  if (outcome.changed) {
    const admins = await query<{ id: number }>('SELECT id FROM staff WHERE is_admin AND active');
    const people = [invoice.createdBy, ...admins.map((person) => person.id)];
    const text =
      outcome.status === 'paid'
        ? `${label}: payment received for ${invoice.number}`
        : `${label} took money for ${invoice.number} that could not be recorded. Please check it.`;
    await notify(people, text, `/sales/invoices/${attempt.invoiceId}`, { dedupeKey: `online:${attemptId}` });
    await logActivity(null, `payment.online_${outcome.status}`, `${label} ${attempt.currency} ${attempt.amount} for ${invoice.number}`);
    if (outcome.status === 'paid') {
      const seller = await one<{ id: number | null }>('SELECT sales_person_id AS id FROM documents WHERE id = $1', [attempt.invoiceId]);
      if (!people.includes(seller?.id ?? null)) await notify([seller?.id], text, `/sales/invoices/${attempt.invoiceId}`, { dedupeKey: `online:${attemptId}` });
      // Staff were told above; this only sends the client's receipt, when switched on.
      await paymentRecorded(paymentId, null, false);
    }
  }
  return outcome.status;
}

/** Catches payers who closed the window before coming back. Run on the timer. */
export async function checkPendingPayments() {
  const pending = await query<{ id: number }>(
    // Least recently looked at first, so every open order gets its turn.
    `SELECT id FROM payment_attempts WHERE status = 'pending' AND gateway_id IS NOT NULL AND created_at > now() - interval '30 days'
     ORDER BY last_checked_at NULLS FIRST, id LIMIT 100`,
  );
  const failures: string[] = [];
  for (const { id } of pending) {
    await confirmAttempt(id).catch((error: Error) => failures.push(error.message));
  }
  if (failures.length) throw new Error(`${failures.length} could not be checked: ${failures[0]}`);
}

/** Setting up gateways: administrators only, because these keys move money. */
export async function gatewayRoutes(app: FastifyInstance) {
  const admin = (request: Parameters<typeof requireActor>[0]) => {
    const actor = requireActor(request);
    if (!actor.isAdmin) throw new HttpError(403, 'Only an administrator can manage payment gateways');
    return actor;
  };
  const providerOf = (request: { params: unknown }) => providerSchema.parse((request.params as { provider: string }).provider);

  /** Secrets are never sent back: only whether each one is saved. */
  const list = async () => {
    const rows = await query<Stored>('SELECT provider, enabled, mode, config_enc AS config FROM payment_gateways');
    return PROVIDERS.map((key) => {
      const gateway = GATEWAYS[key];
      const row = rows.find((item) => item.provider === key);
      const config = row ? keysOf(row) : {};
      return {
        key,
        label: gateway.label,
        recommended: 'recommended' in gateway && gateway.recommended,
        enabled: row?.enabled ?? false,
        mode: row?.mode ?? 'test',
        fields: gateway.fields.map((field) => ({ ...field, saved: !!config[field.name], value: field.secret ? '' : (config[field.name] ?? '') })),
      };
    });
  };

  app.get('/', async (request) => {
    admin(request);
    return list();
  });

  app.put('/:provider', async (request) => {
    const actor = admin(request);
    const provider = providerOf(request);
    const gateway = GATEWAYS[provider];
    const data = z
      .strictObject({ enabled: z.boolean(), mode: z.enum(['test', 'live']), keys: z.record(z.string().max(40), z.string().trim().max(500)) })
      .parse(request.body);
    const existing = await stored(provider);
    const before = existing ? keysOf(existing) : {};
    // An empty box keeps what is saved, so secrets never have to be typed again.
    const config = Object.fromEntries(gateway.fields.map((field) => [field.name, data.keys[field.name] || before[field.name] || '']));
    const missing = gateway.fields.find((field) => !config[field.name]);
    if (missing) throw new HttpError(400, `Enter the ${missing.label}`);
    const wrong = 'validate' in gateway ? gateway.validate?.(config, data.mode) : null;
    if (wrong) throw new HttpError(400, wrong);
    await query(
      `INSERT INTO payment_gateways (provider, enabled, mode, config_enc) VALUES ($1, $2, $3, $4)
       ON CONFLICT (provider) DO UPDATE SET enabled = $2, mode = $3, config_enc = $4, updated_at = now()`,
      [provider, data.enabled, data.mode, encrypt(JSON.stringify(config))],
    );
    await logActivity(actor.id, 'gateway.saved', `${gateway.label} ${data.mode} ${data.enabled ? 'on' : 'off'}`);
    return list();
  });

  app.post('/:provider/test', async (request) => {
    admin(request);
    const provider = providerOf(request);
    const row = await stored(provider);
    if (!row) throw new HttpError(409, 'Save the keys first');
    await GATEWAYS[provider].test(keysOf(row), row.mode);
    return { ok: true };
  });

  app.delete('/:provider', async (request) => {
    const actor = admin(request);
    const provider = providerOf(request);
    await query('DELETE FROM payment_gateways WHERE provider = $1', [provider]);
    await logActivity(actor.id, 'gateway.removed', GATEWAYS[provider].label);
    return list();
  });

  /** Recent attempts, those needing a person first. */
  app.get('/attempts', { preHandler: allow('payments', 'view') }, (request) => {
    const params: unknown[] = [];
    const mine = visibleDocuments(requireActor(request), 'invoices', params);
    return query(
      `SELECT a.id, a.invoice_id AS "invoiceId", d.full_number AS invoice, a.provider, a.mode,
         a.amount::text AS amount, a.currency, a.status, a.note, a.payment_ref AS "paymentRef", a.created_at AS "createdAt"
       FROM payment_attempts a JOIN documents d ON d.id = a.invoice_id WHERE ${mine}
       ORDER BY (a.status = 'review') DESC, a.id DESC LIMIT 100`,
      params,
    );
  });

  app.post('/attempts/:id/handled', { preHandler: allow('payments', 'create') }, async (request) => {
    const params: unknown[] = [paramId(request)];
    const mine = visibleDocuments(requireActor(request), 'invoices', params);
    const done = await one(
      `UPDATE payment_attempts SET status = 'handled' WHERE id = $1 AND status = 'review'
         AND invoice_id IN (SELECT d.id FROM documents d WHERE ${mine}) RETURNING id`,
      params,
    );
    if (!done) throw new HttpError(409, 'Nothing to mark');
    await logActivity(requireActor(request).id, 'payment.review_handled', `attempt #${paramId(request)}`);
    return { ok: true };
  });
}

export async function publicPaymentRoutes(app: FastifyInstance) {
  const limited = { config: { rateLimit: { max: 60, timeWindow: '10 minutes' } } };

  app.get('/providers', limited, async (request) => {
    const { currency } = z.object({ currency: z.string().regex(/^[A-Z]{3}$/) }).parse(request.query);
    return availableProviders(currency);
  });

  const find = async (token: string) => {
    const row = await one<{ id: number }>('SELECT id FROM payment_attempts WHERE token_hash = $1', [sha256(token)]);
    if (!row) throw new HttpError(404, 'Payment not found');
    return row.id;
  };
  const tokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

  app.post('/confirm', limited, async (request) => {
    const { attempt } = z.strictObject({ attempt: tokenSchema }).parse(request.body);
    return { status: await confirmAttempt(await find(attempt)) };
  });

  // PayU brings the browser back with a form posted from its own site. Nothing posted is
  // read or trusted: the visitor is only moved on to the page that asks the gateway.
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_request, _body, done) => done(null, {}));
  app.post('/return', limited, async (request, reply) => {
    const { attempt } = z.object({ attempt: tokenSchema }).parse(request.query);
    return reply.redirect(`${webOrigin()}/pay/return?attempt=${attempt}`, 303);
  });
}
