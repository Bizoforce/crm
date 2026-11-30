import { HttpError } from './http.js';

// Spreadsheets run cells that start with these as formulas, so exports prefix them with a quote.
const FORMULA = /^[=+\-@\t\r]/;

export function toCsv(headers: string[], rows: Record<string, unknown>[]) {
  const cell = (value: unknown) => {
    let text = value === null || value === undefined ? '' : String(value);
    // A plain negative number is not a formula, and has to stay a number.
    if (FORMULA.test(text) && !/^-\d+(\.\d+)?$/.test(text)) text = `'${text}`;
    return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  // Column names can come from custom field labels, so they are treated like any other cell.
  return [headers.map(cell).join(','), ...rows.map((row) => headers.map((header) => cell(row[header])).join(','))].join('\r\n');
}

function parseRows(text: string) {
  const rows: string[][] = [];
  let row: string[] = [];
  let value = '';
  let quoted = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (char !== '"') value += char;
      else if (text[index + 1] === '"') value += text[++index];
      else quoted = false;
    } else if (char === '"' && value === '') quoted = true;
    else if (char === ',') {
      row.push(value);
      value = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[index + 1] === '\n') index++;
      rows.push([...row, value]);
      row = [];
      value = '';
    } else value += char;
  }
  if (quoted) throw new HttpError(400, 'The file has a quote that is never closed');
  if (value !== '' || row.length > 0) rows.push([...row, value]);
  return rows.filter((cells) => cells.some((cell) => cell.trim() !== ''));
}

/** Returns one object per data row, keyed by the lower-cased header names. */
export function fromCsv(text: string) {
  const [headers, ...rows] = parseRows(text.replace(/^﻿/, ''));
  if (!headers || rows.length === 0) throw new HttpError(400, 'The file needs a header row and at least one data row');
  if (rows.length > 1000) throw new HttpError(400, 'Import at most 1000 rows at a time');
  // Checked before the rows are read: every row is walked once for every column.
  if (headers.length > 100) throw new HttpError(400, 'The file has too many columns');
  const keys = headers.map((header) => header.trim().toLowerCase());
  const named = keys.filter(Boolean);
  if (new Set(named).size !== named.length) throw new HttpError(400, 'Two columns have the same name');
  return rows.map((cells) =>
    Object.fromEntries(
      keys.map((key, index) => {
        const cell = (cells[index] ?? '').trim();
        // Undo the export's formula guard.
        return [key, cell.startsWith("'") && FORMULA.test(cell.slice(1)) ? cell.slice(1) : cell];
      }),
    ),
  );
}
