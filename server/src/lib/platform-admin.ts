// The operator's own accounts ("super admins"), kept in the platform database and separate from
// every company's staff. An account can only be made from the server's command line.
import { randomToken, sha256 } from './crypto.js';
import { platformPool } from './db.js';
import { platformOrigin } from './tenant.js';

export const SETUP_HOURS = 24;

const rows = async <Row extends object>(sql: string, params: unknown[] = []) => (await platformPool.query<Row>(sql, params)).rows;

export const auditPlatform = (email: string, action: string, detail = '') =>
  platformPool.query('INSERT INTO platform_audit (email, action, detail) VALUES ($1, $2, $3)', [email, action, detail.slice(0, 300)]);

/**
 * Adds an operator, or starts one over: the old password, authenticator and sessions stop working.
 * Returns the one-time link on which the person chooses both. No password passes the command line.
 */
export async function inviteAdmin(address: string) {
  const email = address.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('That is not an email address');
  const token = randomToken();
  await platformPool.query(
    `INSERT INTO platform_admins (email, setup_hash, setup_expires) VALUES ($1, $2, now() + make_interval(hours => $3))
     ON CONFLICT (email) DO UPDATE SET setup_hash = $2, setup_expires = now() + make_interval(hours => $3),
       password_hash = NULL, totp_secret = NULL, totp_last_step = NULL`,
    [email, sha256(token), SETUP_HOURS],
  );
  await platformPool.query('DELETE FROM platform_sessions WHERE email = $1', [email]);
  await auditPlatform(email, 'admin.invited', 'from the command line');
  // After #, so that opening the page does not put the key in any server's log.
  return `${platformOrigin()}/platform/setup#${token}`;
}

export async function removeAdmin(address: string) {
  const email = address.trim().toLowerCase();
  // Their sessions go with them.
  const gone = await rows('DELETE FROM platform_admins WHERE email = $1 RETURNING email', [email]);
  if (!gone.length) throw new Error(`There is no operator ${email}`);
  await auditPlatform(email, 'admin.removed', 'from the command line');
}

export const listAdmins = () =>
  rows<{ email: string; ready: boolean; lastLoginAt: Date | null }>(
    `SELECT email, password_hash IS NOT NULL AS ready, last_login_at AS "lastLoginAt" FROM platform_admins ORDER BY email`,
  );
