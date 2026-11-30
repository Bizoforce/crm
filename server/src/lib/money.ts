// All money arithmetic is done on whole numbers (BigInt), never floating point.
// Amounts are in hundredths, quantities and tax rates in thousandths.

export function toUnits(value: string, places: number) {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value);
  if (!match || (match[3]?.length ?? 0) > places) throw new Error(`Not a number with at most ${places} decimals: ${value}`);
  const units = BigInt(match[2] + (match[3] ?? '').padEnd(places, '0'));
  return match[1] ? -units : units;
}

export function fromUnits(units: bigint, places = 2) {
  const digits = (units < 0n ? -units : units).toString().padStart(places + 1, '0');
  return `${units < 0n ? '-' : ''}${digits.slice(0, -places)}.${digits.slice(-places)}`;
}

/** Division that rounds halves away from zero. The divisor must be positive. */
export function roundDiv(value: bigint, divisor: bigint) {
  const half = divisor / 2n;
  return value < 0n ? -((-value + half) / divisor) : (value + half) / divisor;
}

export interface Line {
  quantity: string;
  rate: string;
  taxes: { name: string; rate: string }[];
}
export interface Discount {
  type: 'percent' | 'amount';
  value: string;
}

/**
 * 1. Each line is quantity × rate, rounded to the paisa.
 * 2. The discount comes off before tax, spread over lines in proportion to their amount.
 * 3. Each tax (name and rate) is worked out once on everything it applies to, then rounded.
 * 4. Total = subtotal − discount + taxes + adjustment.
 */
export function calculate(lines: Line[], discount: Discount, adjustment: string) {
  const amounts = lines.map((line) => roundDiv(toUnits(line.quantity, 3) * toUnits(line.rate, 2), 1000n));
  const subtotal = amounts.reduce((sum, amount) => sum + amount, 0n);

  const value = toUnits(discount.value, 2);
  const discountTotal = discount.type === 'percent' ? roundDiv(subtotal * value, 10_000n) : value;
  if (value < 0n || discountTotal > subtotal) throw new Error('The discount cannot be more than the subtotal');

  const groups = new Map<string, { name: string; rate: string; taxable: bigint }>();
  lines.forEach((line, index) => {
    for (const tax of line.taxes) {
      const rate = fromUnits(toUnits(tax.rate, 3), 3);
      const key = `${tax.name}|${rate}`;
      const group = groups.get(key) ?? { name: tax.name, rate, taxable: 0n };
      group.taxable += amounts[index];
      groups.set(key, group);
    }
  });
  const taxLines = [...groups.values()].map((group) => {
    const taxable = group.taxable - (subtotal === 0n ? 0n : roundDiv(group.taxable * discountTotal, subtotal));
    return { name: group.name, rate: group.rate, amount: roundDiv(taxable * toUnits(group.rate, 3), 100_000n) };
  });
  const taxTotal = taxLines.reduce((sum, tax) => sum + tax.amount, 0n);

  const total = subtotal - discountTotal + taxTotal + toUnits(adjustment, 2);
  if (total < 0n) throw new Error('The total cannot be negative');
  if (total >= 10n ** 15n) throw new Error('The total is too large');

  return {
    amounts: amounts.map((amount) => fromUnits(amount)),
    subtotal: fromUnits(subtotal),
    discountTotal: fromUnits(discountTotal),
    taxLines: taxLines.map((tax) => ({ ...tax, amount: fromUnits(tax.amount) })),
    taxTotal: fromUnits(taxTotal),
    total: fromUnits(total),
  };
}
