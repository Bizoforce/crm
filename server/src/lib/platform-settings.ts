// What the operator sets on the super admin screen, kept in the platform database. The mail
// password and the CAPTCHA secret are stored encrypted. A setting saved on the screen is used
// instead of the one in the server's settings file.
import { platformPool } from './db.js';
import { decrypt, encrypt } from './secrets.js';

export interface MailSettings {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  password: string;
  from: string;
}

export interface CaptchaSettings {
  siteKey: string;
  secret: string;
}

async function read(key: string) {
  const { rows } = await platformPool.query<{ value: string }>('SELECT value FROM platform_settings WHERE key = $1', [key]);
  return rows[0]?.value;
}

const write = (key: string, value: string) =>
  platformPool.query('INSERT INTO platform_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2', [key, value]);

export const removeSetting = (key: 'mail' | 'captcha') => platformPool.query('DELETE FROM platform_settings WHERE key = $1', [key]);

export async function signupSettings() {
  return { open: (await read('signupOpen')) !== 'no', approval: (await read('signupApproval')) === 'yes' };
}

export async function saveSignupSettings(open: boolean, approval: boolean) {
  await write('signupOpen', open ? 'yes' : 'no');
  await write('signupApproval', approval ? 'yes' : 'no');
}

/** The mail server saved on the screen, if any. */
export async function savedMail(): Promise<MailSettings | null> {
  const stored = await read('mail');
  return stored ? (JSON.parse(decrypt(stored)) as MailSettings) : null;
}

export const saveMail = (settings: MailSettings) => write('mail', encrypt(JSON.stringify(settings)));

/** The "I am human" keys in force, and where they come from. */
export async function captchaSettings(): Promise<(CaptchaSettings & { source: 'screen' | 'file' }) | null> {
  const stored = await read('captcha');
  if (stored) return { ...(JSON.parse(decrypt(stored)) as CaptchaSettings), source: 'screen' };
  const siteKey = process.env.PLATFORM_CAPTCHA_SITE_KEY;
  const secret = process.env.PLATFORM_CAPTCHA_SECRET;
  return siteKey && secret ? { siteKey, secret, source: 'file' } : null;
}

export const saveCaptcha = (settings: CaptchaSettings) => write('captcha', encrypt(JSON.stringify(settings)));

/** On a live server, public sign-up without the check has to be a choice, not an oversight. */
export const captchaMissing = (captcha: CaptchaSettings | null) =>
  !captcha && process.env.NODE_ENV === 'production' && process.env.PLATFORM_CAPTCHA !== 'off';
