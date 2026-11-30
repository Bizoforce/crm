// Merge fields such as {{customer}} in contract and proposal wording. They are filled in when
// the text is saved, so what is stored is exactly what is read and signed.
import { companyProfile, companyToday, formatDate } from './company.js';
import { grouped } from './words.js';

export interface MergeSource {
  customer: string;
  customerAddress?: string;
  subject?: string;
  /** A decimal string, with its currency code. */
  value?: string;
  currency?: string;
  startDate?: string | null;
  endDate?: string | null;
}

/** Fields without a value, and words that are not fields, are left as typed so they are noticed. */
export async function mergeFields(text: string, source: MergeSource) {
  if (!text.includes('{{')) return text;
  const company = await companyProfile();
  const date = (value?: string | null) => formatDate(value ?? null, company.dateFormat);
  const values: Record<string, string> = {
    customer: source.customer,
    customerAddress: source.customerAddress ?? '',
    company: company.companyName ?? '',
    companyAddress: company.companyAddress ?? '',
    subject: source.subject ?? '',
    value: source.value && source.currency ? `${source.currency} ${grouped(source.value, source.currency)}` : '',
    startDate: date(source.startDate),
    endDate: date(source.endDate),
    today: date(await companyToday()),
  };
  return text.replace(/\{\{(\w+)\}\}/g, (field, key: string) => (Object.hasOwn(values, key) && values[key] ? values[key] : field));
}
