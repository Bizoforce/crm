// Reading an uploaded spreadsheet for the staffing imports.
import type { FastifyRequest } from 'fastify';
import { fromCsv } from './csv.js';
import { HttpError } from './http.js';

/**
 * The data rows of an uploaded CSV file. Column names may use spaces or underscores. An unknown
 * column is refused, so that a misspelt one is not silently left out.
 */
export async function importRows(request: FastifyRequest, columns: string[], required: string[]) {
  const upload = await request.file();
  if (!upload) throw new HttpError(400, 'Choose a CSV file');
  const content = await upload.toBuffer();
  // An Excel workbook is a zip file and starts with these two letters.
  if (content.subarray(0, 4).toString('latin1') === 'PK\u0003\u0004') {
    throw new HttpError(400, 'That is an Excel workbook. In Excel, use Save As and choose "CSV UTF-8"');
  }
  const rows = fromCsv(content.toString('utf8')).map((row) =>
    Object.fromEntries(Object.entries(row).map(([key, value]) => [key.replace(/\s+/g, '_'), value])),
  );
  const found = Object.keys(rows[0]);
  const unknown = found.filter((key) => key !== '' && !columns.includes(key));
  if (unknown.length) throw new HttpError(400, `Unknown column "${unknown[0]}". Use: ${columns.join(', ')}`);
  const missing = required.filter((key) => !found.includes(key));
  if (missing.length) throw new HttpError(400, `The column "${missing[0]}" is needed`);
  return rows;
}

/** An error that says which line of the file it is about (line 1 holds the column names). */
export const rowError = (index: number, what: string) => new HttpError(400, `Row ${index + 2}: ${what}`);

/** A date written YYYY-MM-DD or the way the company shows dates, with - or /. Null when it is neither. */
export function readDate(value: string, dateFormat: string) {
  const parts = value.split(/[-/.]/);
  if (parts.length !== 3) return null;
  const order = /^\d{4}$/.test(parts[0]) ? ['YYYY', 'MM', 'DD'] : dateFormat.split('-');
  const named = Object.fromEntries(order.map((name, index) => [name, parts[index]]));
  if (!/^\d{4}$/.test(named.YYYY)) return null;
  const iso = `${named.YYYY}-${named.MM.padStart(2, '0')}-${named.DD.padStart(2, '0')}`;
  const parsed = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(iso) ? iso : null;
}
