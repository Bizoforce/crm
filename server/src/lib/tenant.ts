// Which company a piece of work belongs to. With MULTI_TENANT=yes one installation serves many
// companies, each with its own database, files and mailbox, at its own subdomain of WEB_ORIGIN.
// Without it there is one company and everything here stands still.
import { AsyncLocalStorage } from 'node:async_hooks';

export interface Tenant {
  slug: string;
  name: string;
  /** The company's own database. */
  database: string;
  /** Folder for its files under UPLOAD_DIR/tenants; empty for the folder used before there were companies. */
  uploadDir: string;
  /** Limits the operator set; none when empty. */
  maxUsers?: number | null;
  storageMb?: number | null;
}

const store = new AsyncLocalStorage<Tenant>();

export const multiTenant = () => process.env.MULTI_TENANT === 'yes';
export const currentTenant = () => store.getStore();
/** Tells apart anything kept in memory. Empty with one company. */
export const tenantKey = () => currentTenant()?.slug ?? '';
export const inTenant = <Result>(tenant: Tenant, work: () => Result) => store.run(tenant, work);

// No double hyphen: it also rules out names written to look like other alphabets (xn--).
export const SLUG = /^(?!.*--)[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
// Names that would be mistaken for the platform itself.
export const RESERVED = new Set(['www', 'app', 'admin', 'api', 'mail', 'smtp', 'imap', 'platform', 'static', 'assets', 'support', 'help', 'billing', 'status', 'crm', 'login', 'signup', 'root', 'test', 'auth', 'account', 'accounts', 'secure', 'security', 'pay', 'payment', 'payments', 'portal',
  'webmail', 'autodiscover', 'autoconfig', 'postmaster', 'ns1', 'ns2', 'ftp', 'cpanel', 'help-desk', 'info']);

/** The platform's own address, where companies sign up. */
export const platformOrigin = () => process.env.WEB_ORIGIN ?? '';

export function originFor(slug: string) {
  const base = new URL(platformOrigin());
  return `${base.protocol}//${slug}.${base.host}`;
}

/** The address of the company being served, for links sent to people. */
export const webOrigin = () => {
  const tenant = multiTenant() ? currentTenant() : undefined;
  return tenant ? originFor(tenant.slug) : platformOrigin();
};

/** The company named by a Host header: its slug, null for the platform's own address, undefined for neither. */
export function slugFromHost(host: string) {
  const base = new URL(platformOrigin()).hostname;
  const name = host.toLowerCase().replace(/:\d+$/, '');
  if (name === base) return null;
  if (!name.endsWith(`.${base}`)) return undefined;
  const slug = name.slice(0, -base.length - 1);
  return SLUG.test(slug) ? slug : undefined;
}
