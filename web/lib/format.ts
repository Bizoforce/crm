// Dates and times, shown the way the company chose under Settings. Layouts and public pages
// call setCompanyFormat as soon as they know the company's choice.
let zone = 'UTC';
let pattern = 'DD-MM-YYYY';

export function setCompanyFormat(company?: Record<string, string>) {
  if (company?.timezone) zone = company.timezone;
  if (company?.dateFormat) pattern = company.dateFormat;
}

const write = (year: string, month: string, day: string) => pattern.replace('YYYY', year).replace('MM', month).replace('DD', day);

/** A calendar date stored as YYYY-MM-DD. It is never shifted by a time zone. */
export function date(value: string | null | undefined) {
  if (!value) return '';
  const [year, month, day] = value.slice(0, 10).split('-');
  return write(year, month, day);
}

const parts = (moment: Date) =>
  Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(moment)
      .map((part) => [part.type, part.value]),
  );

/** A moment in time, shown in the company's time zone. */
export function when(value: string) {
  const p = parts(new Date(value));
  return `${write(p.year, p.month, p.day)} ${p.hour}:${p.minute}`;
}

/** Stored wording such as an activity entry, with any raw moment in it shown the company's way. */
export const readable = (text: string) => text.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?Z/g, when);

/** Today as YYYY-MM-DD where the company is: the form date inputs and comparisons use. */
export function today() {
  const p = parts(new Date());
  return `${p.year}-${p.month}-${p.day}`;
}
