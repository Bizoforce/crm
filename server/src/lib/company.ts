// The company's own details and how it likes dates shown.
import { one, query } from './db.js';
import { sha256 } from './crypto.js';

export const DEFAULT_DATE_FORMAT = 'DD-MM-YYYY';

const KEYS = ['companyName', 'companyAddress', 'companyPhone', 'companyTaxNumber', 'timezone', 'dateFormat', 'logoFile', 'hiddenMenu', 'accentColor'];

/**
 * What printed documents, the portal and the screens need. Safe to show to outsiders:
 * the logo is given as a version tag, never as its file name.
 */
export async function companyProfile() {
  const rows = await query<{ key: string; value: string }>('SELECT key, value FROM settings WHERE key = ANY($1)', [KEYS]);
  const { logoFile, ...values } = Object.fromEntries(rows.map((row) => [row.key, row.value])) as Record<string, string>;
  return {
    ...values,
    timezone: values.timezone ?? 'UTC',
    dateFormat: values.dateFormat ?? DEFAULT_DATE_FORMAT,
    logo: logoFile ? sha256(logoFile).slice(0, 10) : '',
  } as Record<string, string>;
}

/** Today's date, YYYY-MM-DD, where the company is. */
export const companyToday = async () => (await one<{ today: string }>('SELECT company_today() AS today'))!.today;

/** Writes a YYYY-MM-DD date the way the company chose, for emails and notices. */
export function formatDate(iso: string | null, format = DEFAULT_DATE_FORMAT) {
  if (!iso) return '';
  const [year, month, day] = iso.split('-');
  return format.replace('YYYY', year).replace('MM', month).replace('DD', day);
}
