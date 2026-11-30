// Stored settings of outside services, and the one door through which they are called.
import { one, query } from './db.js';
import { decrypt, encrypt } from './secrets.js';

export type Service = 'inbox' | 'sms' | 'ai' | 'captcha';
export type Config = Record<string, string>;

let http: typeof fetch = (...args) => fetch(...args);
/** Tests stand in for outside services here. */
export const setServiceHttp = (next: typeof fetch) => (http = next);
export const callService = (url: string, init: RequestInit = {}) => http(url, { ...init, signal: AbortSignal.timeout(20_000) });

export async function readIntegration(name: Service) {
  const row = await one<{ enabled: boolean; config: string }>('SELECT enabled, config_enc AS config FROM integrations WHERE name = $1', [name]);
  return row ? { enabled: row.enabled, config: JSON.parse(decrypt(row.config)) as Config } : null;
}

/** The settings, only if the service is switched on. */
export async function enabledConfig(name: Service) {
  const found = await readIntegration(name);
  return found?.enabled ? found.config : null;
}

export async function saveIntegration(name: Service, enabled: boolean, config: Config) {
  await query(
    `INSERT INTO integrations (name, enabled, config_enc) VALUES ($1, $2, $3)
     ON CONFLICT (name) DO UPDATE SET enabled = $2, config_enc = $3, updated_at = now()`,
    [name, enabled, encrypt(JSON.stringify(config))],
  );
}
