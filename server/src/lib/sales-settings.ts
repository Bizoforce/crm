// Preferences of the sales screens, kept in the settings table like other settings.
import type pg from 'pg';
import { query } from './db.js';

export const settingValues = async (keys: string[], client?: pg.PoolClient) =>
  Object.fromEntries(
    (client ? (await client.query<{ key: string; value: string }>('SELECT key, value FROM settings WHERE key = ANY($1)', [keys])).rows : await query<{ key: string; value: string }>('SELECT key, value FROM settings WHERE key = ANY($1)', [keys])).map((row) => [row.key, row.value]),
  ) as Record<string, string>;

export const DOCUMENT_KINDS = ['proposal', 'estimate', 'invoice', 'credit_note'] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

const camel = (kind: DocumentKind) => (kind === 'credit_note' ? 'creditNote' : kind);

export const settingKey = (kind: DocumentKind, what: 'Prefix' | 'Padding' | 'DueDays' | 'Terms' | 'Note') => `${camel(kind)}${what}`;

export interface KindDefaults {
  /** Days from the date until it is due or stops being valid. Null means leave empty. */
  dueDays: number | null;
  terms: string;
  note: string;
}

export async function defaultsFor(kind: DocumentKind, client?: pg.PoolClient): Promise<KindDefaults> {
  const values = await settingValues([settingKey(kind, 'DueDays'), settingKey(kind, 'Terms'), settingKey(kind, 'Note')], client);
  const days = values[settingKey(kind, 'DueDays')];
  return {
    dueDays: days ? Number(days) : null,
    terms: values[settingKey(kind, 'Terms')] ?? '',
    note: values[settingKey(kind, 'Note')] ?? '',
  };
}

export async function salesDefaults() {
  const entries = await Promise.all(DOCUMENT_KINDS.map(async (kind) => [kind, await defaultsFor(kind)] as const));
  const taxes = (await settingValues(['defaultTaxIds'])).defaultTaxIds ?? '';
  return {
    ...(Object.fromEntries(entries) as Record<DocumentKind, KindDefaults>),
    taxIds: taxes ? taxes.split(',').map(Number) : [],
  };
}

export const DEFAULT_PREFIX = { proposal: 'PRO-', estimate: 'EST-', invoice: 'INV-', credit_note: 'CN-' } as const;

/** The prefix and padding in force for a document dated `date`, and how a number then reads. */
export async function numberFormat(client: pg.PoolClient, kind: DocumentKind, date: string) {
  const keys = [settingKey(kind, 'Prefix'), settingKey(kind, 'Padding')];
  const rows = (await client.query<{ key: string; value: string }>('SELECT key, value FROM settings WHERE key = ANY($1)', [keys])).rows;
  const stored = Object.fromEntries(rows.map((row) => [row.key, row.value]));
  const prefix = resolvePrefix(stored[keys[0]] ?? DEFAULT_PREFIX[kind], date);
  const padding = Number(stored[keys[1]] || 6);
  return { prefix, padding, label: (number: number) => prefix + String(number).padStart(padding, '0') };
}

export const addDays =(date: string, days: number) => new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);

/** The year tokens a prefix may hold. The financial year runs April to March, as in India. */
export function resolvePrefix(prefix: string, date: string) {
  const year = Number(date.slice(0, 4));
  const start = Number(date.slice(5, 7)) >= 4 ? year : year - 1;
  return prefix
    .replaceAll('{YYYY}', String(year))
    .replaceAll('{YY}', date.slice(2, 4))
    .replaceAll('{FY}', `${start}-${String((start + 1) % 100).padStart(2, '0')}`);
}
