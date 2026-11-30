// Money written out for people: digit grouping and the amount in words. Works on the decimal
// text itself, so nothing passes through floating point.

const SMALL = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen',
  'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

const underHundred = (n: number) => (n < 20 ? SMALL[n] : [TENS[Math.floor(n / 10)], SMALL[n % 10]].filter(Boolean).join(' '));
const underThousand = (n: number) =>
  [n >= 100 ? `${SMALL[Math.floor(n / 100)]} Hundred` : '', underHundred(n % 100)].filter(Boolean).join(' ');

/** Indian counting: thousand, lakh (1,00,000), crore (1,00,00,000). */
function indian(n: bigint): string {
  const crore = n / 10_000_000n;
  const rest = Number(n % 10_000_000n);
  return [
    crore > 0n ? `${indian(crore)} Crore` : '',
    rest >= 100_000 ? `${underHundred(Math.floor(rest / 100_000))} Lakh` : '',
    Math.floor(rest / 1000) % 100 ? `${underHundred(Math.floor(rest / 1000) % 100)} Thousand` : '',
    underThousand(rest % 1000),
  ]
    .filter(Boolean)
    .join(' ');
}

const SCALES = ['', 'Thousand', 'Million', 'Billion', 'Trillion', 'Quadrillion'];
function western(n: bigint) {
  const parts: string[] = [];
  for (let index = 0; n > 0n && index < SCALES.length; index++, n /= 1000n) {
    const group = Number(n % 1000n);
    if (group) parts.unshift([underThousand(group), SCALES[index]].filter(Boolean).join(' '));
  }
  return parts.join(' ');
}

/** "1234567.50", "INR" → "Rupees Twelve Lakh Thirty Four Thousand Five Hundred Sixty Seven and Fifty Paise Only". */
export function amountInWords(value: string, currency: string) {
  const [whole, fraction = ''] = value.replace('-', '').split('.');
  const units = BigInt(whole);
  const cents = Number(fraction.padEnd(2, '0').slice(0, 2));
  const rupees = currency === 'INR';
  const words = (rupees ? indian(units) : western(units)) || 'Zero';
  const tail = cents ? (rupees ? ` and ${underHundred(cents)} Paise` : ` and ${String(cents).padStart(2, '0')}/100`) : '';
  return `${value.startsWith('-') ? 'Minus ' : ''}${rupees ? 'Rupees' : currency} ${words}${tail} Only`;
}

/** Digit grouping: 1234567.00 reads 12,34,567.00 in rupees and 1,234,567.00 otherwise. */
export function grouped(value: string, currency: string) {
  const [whole, fraction = '00'] = value.replace('-', '').split('.');
  const format = currency === 'INR' ? 'en-IN' : 'en-US';
  return `${value.startsWith('-') ? '-' : ''}${BigInt(whole).toLocaleString(format)}.${fraction}`;
}
