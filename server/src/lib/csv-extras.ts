// Custom fields, tags and people in CSV files, for the lead and customer imports and exports.
import { query } from './db.js';

export interface CsvField {
  id: number;
  label: string;
  type: string;
  options: string[];
  /** The column name in the file. */
  header: string;
}

/** Custom fields as columns. One whose label is also a built-in column is marked, so neither is lost. */
export async function csvFields(entity: 'customer' | 'lead', builtIn: string[]): Promise<CsvField[]> {
  const fields = await query<Omit<CsvField, 'header'>>(
    'SELECT id, label, type, options FROM custom_fields WHERE entity = $1 AND active ORDER BY position, id',
    [entity],
  );
  return fields.map((field) => {
    const name = field.label.toLowerCase().trim();
    return { ...field, header: builtIn.includes(name) ? `${name} (custom)` : name };
  });
}

/** Adds one value per custom field to a row being exported. */
export function putCustom(row: Record<string, unknown>, fields: CsvField[], custom: Record<string, unknown>) {
  for (const field of fields) {
    const value = custom[String(field.id)];
    row[field.header] = value === true ? 'yes' : value === false ? 'no' : (value ?? '');
  }
}

/** The custom values given in one imported row, ready for checkCustom; undefined when there are none. */
export function takeCustom(row: Record<string, string>, fields: CsvField[]) {
  const values: Record<string, string | boolean> = {};
  for (const field of fields) {
    const value = row[field.header] ?? '';
    if (value === '') continue;
    values[String(field.id)] = field.type === 'checkbox' ? /^(yes|true|1)$/i.test(value) : value;
  }
  return Object.keys(values).length ? values : undefined;
}

/** "a; b" or "a, b" as a list. */
export const splitList = (value: string | undefined) =>
  (value ?? '')
    .split(/[;,]/)
    .map((part) => part.trim())
    .filter(Boolean);

/** Finds an active member of staff by email address or full name. */
export async function staffFinder() {
  const staff = await query<{ id: number; email: string; name: string }>(
    `SELECT id, lower(email) AS email, lower(concat_ws(' ', first_name, last_name)) AS name FROM staff WHERE active`,
  );
  return (value: string) => {
    const wanted = value.trim().toLowerCase();
    const named = staff.filter((person) => person.name === wanted);
    // A name two people share does not say which one.
    return staff.find((person) => person.email === wanted)?.id ?? (named.length === 1 ? named[0].id : undefined);
  };
}

/** Phone numbers compared by their last ten digits, so +91 and spacing do not matter. */
export const phoneKey = (value: string) => {
  const digits = value.replace(/\D/g, '');
  return digits.length >= 7 ? digits.slice(-10) : '';
};
export const phoneSql = (column: string) => `right(regexp_replace(${column}, '\\D', '', 'g'), 10)`;
