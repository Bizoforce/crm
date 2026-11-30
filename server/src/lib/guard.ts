// Small defences shared across the app.
import { HttpError } from './http.js';
import { tenantKey } from './tenant.js';

// A PNG's header states its size, and the PDF library reserves memory from that statement.
// A tiny file claiming to be enormous would freeze the server, so the claim is checked first.
export function pngWithin(bytes: Buffer, maxWidth: number, maxHeight: number) {
  if (bytes.length < 24 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' || bytes.subarray(12, 16).toString('latin1') !== 'IHDR') {
    return false;
  }
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  return width > 0 && height > 0 && width <= maxWidth && height <= maxHeight;
}

// Wrong passwords per account, whatever address they come from. Kept in memory: there is one
// API process, and a restart clearing it is acceptable.
const WINDOW = 15 * 60 * 1000;
const LIMIT = 10;
const CEILING = 200;
const failures = new Map<string, number[]>();

// The same address in two companies is two different accounts.
const key = (account: string) => `${tenantKey()}|${account}`;
const recent = (account: string, whole = false) => (failures.get(whole ? account : key(account)) ?? []).filter((time) => time > Date.now() - WINDOW);

export function assertNotLocked(account: string, limit = LIMIT) {
  if (recent(account).length >= limit) throw new HttpError(429, 'Too many wrong attempts for this account. Try again in 15 minutes.');
}

export function recordFailure(account: string) {
  // Guessing at made-up addresses must not grow this without end.
  // The oldest are dropped, a few at a time: clearing everything would undo every lock at once.
  for (const oldest of failures.keys()) {
    if (failures.size < 10_000) break;
    if (recent(oldest, true).length < LIMIT) failures.delete(oldest);
  }
  // No more than the highest limit anyone asks for is worth keeping.
  failures.set(key(account), [...recent(account), Date.now()].slice(-CEILING));
}

export const clearFailures = (account: string) => failures.delete(key(account));

/** The address as it may be written to a log: private keys in paths and queries removed. */
export const redactUrl = (url: string) => url.split('?')[0].replace(/[A-Za-z0-9_-]{32,}/g, '[key]') + (url.includes('?') ? '?[removed]' : '');
