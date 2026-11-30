// Setting up outside services (administrators only), and checking them.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { query } from '../lib/db.js';
import { HttpError, logActivity, requireActor } from '../lib/http.js';
import { callService, enabledConfig, readIntegration, saveIntegration, type Config, type Service } from '../lib/integrations.js';
import { AI_MODELS, testAi } from './ai.js';
import { checkInbox, testInbox } from './inbox.js';
import { sendSms } from './sms.js';

interface Definition {
  /** Names of the settings that are secrets: never sent back to the browser. */
  secrets: string[];
  fields: z.ZodType<Config>;
  /** Returns what is missing, or null. */
  missing: (config: Config) => string | null;
}

const need = (config: Config, names: Record<string, string>) => {
  const name = Object.keys(names).find((key) => !config[key]);
  return name ? `Enter the ${names[name]}` : null;
};
const value = z.string().trim().max(500).default('');

const SERVICES: Record<Service, Definition> = {
  inbox: {
    secrets: ['password'],
    fields: z.strictObject({
      auth: z.enum(['password', 'sending']).default('password'),
      host: value,
      port: z.string().regex(/^\d{0,5}$/).default('993'),
      username: value,
      password: value,
      deliverAs: z.enum(['tickets', 'leads']).default('tickets'),
      departmentId: z.string().regex(/^\d{0,9}$/).default(''),
    }),
    missing: (config) =>
      (config.auth === 'password' ? need(config, { host: 'mail server', username: 'username', password: 'password' }) : null) ??
      (config.deliverAs === 'tickets' ? need(config, { departmentId: 'department for new tickets' }) : null),
  },
  sms: {
    secrets: ['authToken', 'authKey'],
    fields: z.strictObject({
      provider: z.enum(['twilio', 'msg91']).default('twilio'),
      accountSid: value,
      authToken: value,
      from: value,
      authKey: value,
      templateId: value,
      reminders: z.enum(['yes', 'no']).default('no'),
    }),
    missing: (config) =>
      config.provider === 'twilio'
        ? need(config, { accountSid: 'Account SID', authToken: 'Auth token', from: 'sending number' })
        : need(config, { authKey: 'Auth key', templateId: 'template ID' }),
  },
  ai: {
    secrets: ['apiKey'],
    fields: z.strictObject({ apiKey: value, model: z.enum(AI_MODELS).default('claude-opus-5-5') }),
    missing: (config) => need(config, { apiKey: 'API key' }),
  },
  captcha: {
    secrets: ['secretKey'],
    fields: z.strictObject({ siteKey: value, secretKey: value }),
    missing: (config) => need(config, { siteKey: 'site key', secretKey: 'secret key' }),
  },
};
const nameSchema = z.enum(['inbox', 'sms', 'ai', 'captcha']);

function admin(request: FastifyRequest) {
  const actor = requireActor(request);
  if (!actor.isAdmin) throw new HttpError(403, 'Only an administrator can manage integrations');
  return actor;
}
const nameOf = (request: FastifyRequest) => nameSchema.parse((request.params as { name: string }).name);

async function view(name: Service) {
  const found = await readIntegration(name);
  const config = found?.config ?? {};
  const secrets = SERVICES[name].secrets;
  return {
    enabled: found?.enabled ?? false,
    values: Object.fromEntries(Object.entries(config).filter(([key]) => !secrets.includes(key))),
    saved: secrets.filter((key) => config[key]),
  };
}
const all = async () => Object.fromEntries(await Promise.all(nameSchema.options.map(async (name) => [name, await view(name)])));

export async function integrationRoutes(app: FastifyInstance) {
  app.get('/', async (request) => {
    admin(request);
    return {
      ...(await all()),
      departments: await query('SELECT id, name FROM departments ORDER BY name'),
      models: AI_MODELS,
    };
  });

  app.put('/:name', async (request) => {
    const actor = admin(request);
    const name = nameOf(request);
    const { enabled, values } = z.strictObject({ enabled: z.boolean(), values: z.record(z.string(), z.string()) }).parse(request.body);
    const config = SERVICES[name].fields.parse(values);
    const before = (await readIntegration(name))?.config ?? {};
    // A saved password goes only to the server it was typed for.
    if (name === 'inbox' && !config.password && (config.host !== before.host || config.username !== before.username)) {
      before.password = '';
    }
    // With the sending sign-in, its token may only ever go to the provider's own server.
    if (name === 'inbox' && config.auth === 'sending') config.host = '';
    // An empty secret box keeps the saved one.
    for (const key of SERVICES[name].secrets) config[key] ||= before[key] ?? '';
    const problem = SERVICES[name].missing(config);
    if (enabled && problem) throw new HttpError(400, problem);
    await saveIntegration(name, enabled, config);
    await logActivity(actor.id, 'integration.saved', `${name} ${enabled ? 'on' : 'off'}`);
    return view(name);
  });

  app.delete('/:name', async (request) => {
    const actor = admin(request);
    const name = nameOf(request);
    await query('DELETE FROM integrations WHERE name = $1', [name]);
    await logActivity(actor.id, 'integration.removed', name);
    return view(name);
  });

  app.post('/:name/test', { config: { rateLimit: { max: 10, timeWindow: '10 minutes' } } }, async (request) => {
    admin(request);
    const name = nameOf(request);
    const found = await readIntegration(name);
    if (!found) throw new HttpError(409, 'Save the settings first');
    const body = z.strictObject({ to: z.string().max(20).default('') }).parse(request.body ?? {});
    if (name === 'inbox') await testInbox(found.config);
    else if (name === 'ai') await testAi(found.config.apiKey, found.config.model);
    else if (name === 'sms') await sendSms(body.to, 'Test message from your CRM.');
    else throw new HttpError(400, 'Open a public form to check CAPTCHA');
    return { ok: true };
  });

  app.post('/inbox/check', async (request) => {
    admin(request);
    return checkInbox();
  });

  app.get('/log', async (request) => {
    admin(request);
    return {
      email: await query(
        `SELECT id, from_address AS "from", subject, outcome, href, created_at AS "createdAt" FROM inbound_messages ORDER BY id DESC LIMIT 100`,
      ),
      sms: await query(`SELECT id, recipient, body, status, error, created_at AS "createdAt" FROM sms_log ORDER BY id DESC LIMIT 100`),
    };
  });
}

/** The CAPTCHA's public key, when one is switched on. */
export async function captchaPublicRoutes(app: FastifyInstance) {
  app.get('/', { config: { rateLimit: { max: 60, timeWindow: '5 minutes' } } }, async () => ({
    siteKey: (await enabledConfig('captcha'))?.siteKey ?? '',
  }));
}

/** Refuses the request unless the CAPTCHA is off or was solved. */
export async function requireCaptcha(answer: string, ip: string) {
  const config = await enabledConfig('captcha');
  if (config) await verifyTurnstile(config.secretKey, answer, ip);
}

/** Asks Cloudflare whether the box was really solved. */
export async function verifyTurnstile(secret: string, answer: string, ip: string) {
  const response = await callService('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    body: new URLSearchParams({ secret, response: answer, remoteip: ip }),
  }).catch(() => null);
  const result: any = await response?.json().catch(() => null);
  if (!result?.success) throw new HttpError(400, 'Please complete the “I am human” check and try again');
}
