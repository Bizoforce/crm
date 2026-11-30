// What a client is charged and a candidate or vendor is paid, on submissions and deployments.
import { z } from 'zod';
import { HttpError } from './http.js';
import { can, type Actor } from './permissions.js';
import { id } from './records.js';

export const rate = z.union([z.string().regex(/^\d{1,11}(\.\d{1,2})?$/, 'Enter a rate such as 85000 or 850.50'), z.literal('')]).transform((v) => v || null);
export const rateShape = {
  billRate: rate.optional(),
  payRate: rate.optional(),
  rateUnit: z.enum(['month', 'day', 'hour']).optional(),
  currencyId: id.nullable().optional(),
};
export const RATE_KEYS = ['billRate', 'payRate', 'rateUnit', 'currencyId'] as const;

/** Rates may only be sent by someone allowed to set them. */
export function checkRates(actor: Actor, data: Partial<Record<(typeof RATE_KEYS)[number], unknown>>) {
  // Without seeing them a person would save the blanks shown instead.
  if (RATE_KEYS.some((key) => data[key] !== undefined) && !(can(actor, 'rates', 'view') && can(actor, 'rates', 'edit'))) {
    throw new HttpError(403, 'You cannot set rates');
  }
  if ((data.billRate || data.payRate) && !data.currencyId) throw new HttpError(400, 'Choose the currency of the rate');
}

/** Takes the rates out of rows for someone who may not see them. */
export function hideRates<Row extends object>(actor: Actor, rows: Row[]) {
  if (can(actor, 'rates', 'view')) return rows;
  return rows.map((row) => ({ ...row, billRate: null, payRate: null, currency: null, currencyId: null }));
}
