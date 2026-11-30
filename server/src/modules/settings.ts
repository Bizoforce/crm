import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { query, transaction } from '../lib/db.js';
import { allow, HttpError, logActivity, requireActor } from '../lib/http.js';

// Only listed keys can be stored. Each phase adds its own.
const settingsSchema = z
  .strictObject({
    companyName: z.string().max(200),
    companyAddress: z.string().max(1000),
    companyPhone: z.string().max(50),
    companyTaxNumber: z.string().max(50),
    // May hold {YYYY}, {YY} or {FY} (the April to March financial year).
    proposalPrefix: z.string().max(20),
    estimatePrefix: z.string().max(20),
    invoicePrefix: z.string().max(20),
    creditNotePrefix: z.string().max(20),
    overdueReminderDays: z.string().regex(/^\d{1,3}$/),
    estimateReminderDays: z.string().regex(/^\d{1,3}$/),
    ticketAutoCloseDays: z.string().regex(/^\d{1,3}$/),
    // Days of the week nobody works (0 = Sunday), left out when leave days are counted.
    weeklyOffDays: z.string().regex(/^([0-6](,[0-6])*)?$/, 'Use numbers 0 to 6, such as 0,6'),
    // How many days before a purchase order ends to remind people.
    poReminderDays: z.string().regex(/^(\d{1,3}(,\d{1,3}){0,5})?$/, 'Use numbers such as 30,15,7'),
    // Whether published, non-internal help articles can be read without signing in.
    publicKnowledgeBase: z.enum(['yes', 'no']),
    // Whether strangers may ask for a portal account. Staff still approve each one.
    portalRegistration: z.enum(['yes', 'no']),
    privacyPolicy: z.string().max(20_000),
    termsOfUse: z.string().max(20_000),
    // Menu entries nobody is shown, as a comma separated list of their addresses. Hiding is not a permission.
    hiddenMenu: z.string().max(1000).regex(/^[a-z0-9/,-]*$/),
    accentColor: z.enum(['', 'teal', 'rose', 'amber', 'slate']),
    // Must be a zone both JavaScript can display and PostgreSQL knows (checked on save).
    timezone: z.string().max(64).refine((zone) => {
      try {
        new Intl.DateTimeFormat('en', { timeZone: zone });
        return true;
      } catch {
        return false;
      }
    }, 'Unknown time zone'),
    dateFormat: z.enum(['DD-MM-YYYY', 'MM-DD-YYYY', 'YYYY-MM-DD']),
  })
  .partial();

const readAll = async () =>
  Object.fromEntries((await query<{ key: string; value: string }>('SELECT key, value FROM settings')).map((row) => [row.key, row.value]));

export async function settingsRoutes(app: FastifyInstance) {
  app.get('/', { preHandler: allow('settings', 'view') }, readAll);

  app.put('/', { preHandler: allow('settings', 'edit') }, async (request) => {
    const actor = requireActor(request);
    const data = settingsSchema.parse(request.body);
    if (data.timezone && (await query('SELECT 1 FROM pg_timezone_names WHERE name = $1', [data.timezone])).length === 0) {
      throw new HttpError(400, 'timezone: Unknown time zone');
    }
    const entries = Object.entries(data) as [string, string][];
    await transaction(async (client) => {
      for (const entry of entries) {
        await client.query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', entry);
      }
    });
    await logActivity(actor.id, 'settings.updated', entries.map(([key]) => key).join(', '));
    return readAll();
  });
}
