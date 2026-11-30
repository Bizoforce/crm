import { hashPassword } from './lib/crypto.js';
import { migrate, pool, query } from './lib/db.js';

const email = process.env.SEED_ADMIN_EMAIL?.toLowerCase();
const password = process.env.SEED_ADMIN_PASSWORD;
if (!email || !password) throw new Error('Set SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD');
if (process.env.NODE_ENV === 'production' && password.length < 12) {
  throw new Error('Use at least 12 characters for the first administrator password');
}

await migrate();
// Creates the first administrator only; an existing account is never overwritten.
await query(
  `INSERT INTO staff (email, first_name, last_name, is_admin, password_hash)
   VALUES ($1, 'Admin', 'User', true, $2) ON CONFLICT (email) DO NOTHING`,
  [email, await hashPassword(password)],
);
console.log(`Administrator ready: ${email}`);
await pool.end();
