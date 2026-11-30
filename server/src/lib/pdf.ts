// Invoices, quotes, credit notes and receipts as PDF files. The built-in PDF fonts cover
// Latin letters only, so money is written with its currency code and other scripts will not print.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import PDFDocument from 'pdfkit';
import { companyProfile, formatDate } from './company.js';
import { one } from './db.js';
import { uploadDir } from '../modules/files.js';
import { pngWithin } from './guard.js';
import { amountInWords, grouped } from './words.js';

type Doc = InstanceType<typeof PDFDocument>;

export interface PrintedDocument {
  path: string;
  number: string;
  issueDate: string;
  dueDate: string | null;
  status: string;
  currency: string;
  clientName: string;
  clientAddress: string;
  clientTaxNo: string;
  shipTo: string;
  subject: string;
  lines: { name: string; description: string; hsn?: string; quantity: string; unit: string; rate: string; amount: string; taxes: { name: string; rate: string }[] }[];
  body?: string;
  payments?: { paidOn: string; mode: string; reference: string; amount: string }[];
  paymentInstructions?: { name: string; description: string }[];
  /** A data URL of the company's authorised signature picture. */
  authorisedSignature?: string | null;
  /** Where the balance can be paid online; empty when no gateway takes this currency. */
  payUrl?: string;
  subtotal: string;
  discountTotal: string;
  taxLines: { name: string; rate: string; amount: string }[];
  adjustment: string;
  total: string;
  settled: string;
  balance: string;
  notes: string;
  terms: string;
  respondedBy?: string | null;
  signatureImage?: string | null;
}

const TITLE: Record<string, string> = { invoices: 'INVOICE', estimates: 'ESTIMATE', proposals: 'PROPOSAL', 'credit-notes': 'CREDIT NOTE' };
const LEFT = 50;
const WIDTH = 495;

async function logo() {
  const row = await one<{ value: string }>("SELECT value FROM settings WHERE key = 'logoFile'");
  const bytes = row ? await readFile(path.join(uploadDir(), row.value)).catch(() => null) : null;
  // A PNG's stated size is checked before the library trusts it. JPEGs are not read that way.
  return bytes && (bytes[0] !== 0x89 || pngWithin(bytes, 4000, 4000)) ? bytes : null;
}

function finish(doc: Doc) {
  return new Promise<Buffer>((resolve, reject) => {
    const parts: Buffer[] = [];
    doc.on('data', (part: Buffer) => parts.push(part));
    doc.on('end', () => resolve(Buffer.concat(parts)));
    doc.on('error', reject);
    doc.end();
  });
}

async function header(doc: Doc, title: string, details: string[]) {
  const company = await companyProfile();
  const image = await logo();
  const top = doc.y;
  if (image) {
    // A damaged image must not stop the document being produced.
    try {
      doc.image(image, LEFT, top, { fit: [160, 50] });
      doc.y = top + 56;
    } catch {
      doc.y = top;
    }
  }
  doc.font('Helvetica-Bold').fontSize(12).text(company.companyName ?? '', LEFT, doc.y, { width: 260 });
  doc.font('Helvetica').fontSize(9);
  for (const line of [company.companyAddress, company.companyPhone, company.companyTaxNumber && `Tax number: ${company.companyTaxNumber}`]) {
    if (line) doc.text(line, { width: 260 });
  }
  const leftBottom = doc.y;
  doc.font('Helvetica-Bold').fontSize(16).text(title, 330, top, { width: 215, align: 'right' });
  doc.font('Helvetica').fontSize(9);
  for (const line of details) doc.text(line, 330, doc.y, { width: 215, align: 'right' });
  doc.y = Math.max(leftBottom, doc.y) + 16;
  return company;
}

/** Starts a new page when `height` would not fit. */
const room = (doc: Doc, height: number) => {
  if (doc.y + height > doc.page.height - 50) doc.addPage();
};

async function draw(doc: Doc, data: PrintedDocument) {
  const { dateFormat } = await companyProfile();
  await header(doc, TITLE[data.path] ?? 'DOCUMENT', [
    data.number,
    `Date: ${formatDate(data.issueDate, dateFormat)}`,
    ...(data.dueDate ? [`Due / valid until: ${formatDate(data.dueDate, dateFormat)}`] : []),
    ...(data.status === 'draft' || data.status === 'cancelled' ? [data.status.toUpperCase()] : []),
  ]);

  const top = doc.y;
  doc.font('Helvetica').fontSize(8).text('TO', LEFT, top);
  doc.font('Helvetica-Bold').fontSize(10).text(data.clientName, { width: 240 });
  doc.font('Helvetica').fontSize(9);
  if (data.clientAddress) doc.text(data.clientAddress, { width: 240 });
  if (data.clientTaxNo) doc.text(`Tax number: ${data.clientTaxNo}`);
  let bottom = doc.y;
  if (data.shipTo) {
    doc.fontSize(8).text('SHIP TO', 310, top);
    doc.fontSize(9).text(data.shipTo, 310, doc.y, { width: 235 });
    bottom = Math.max(bottom, doc.y);
  }
  doc.y = bottom + 12;
  if (data.subject) doc.font('Helvetica-Bold').fontSize(10).text(data.subject, LEFT, doc.y, { width: WIDTH });
  if (data.body) doc.moveDown(0.5).font('Helvetica').fontSize(10).text(data.body, LEFT, doc.y, { width: WIDTH });
  const show = (value: string) => grouped(value, data.currency);

  // The HSN/SAC column appears only when a line has a code.
  const coded = data.lines.some((line) => line.hsn);
  const columns = [
    { x: LEFT, width: coded ? 145 : 200, title: 'Item', align: 'left' as const },
    ...(coded ? [{ x: 200, width: 50, title: 'HSN/SAC', align: 'left' as const }] : []),
    { x: 255, width: 55, title: 'Qty', align: 'right' as const },
    { x: 315, width: 70, title: 'Rate', align: 'right' as const },
    { x: 390, width: 75, title: 'Tax', align: 'left' as const },
    { x: 465, width: 80, title: 'Amount', align: 'right' as const },
  ];
  const row = (cells: string[], bold = false) => {
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(9);
    const height = Math.max(...cells.map((cell, index) => doc.heightOfString(cell, { width: columns[index].width })));
    room(doc, height + 6);
    const y = doc.y;
    cells.forEach((cell, index) => doc.text(cell, columns[index].x, y, { width: columns[index].width, align: columns[index].align }));
    doc.y = y + height + 5;
    doc.moveTo(LEFT, doc.y - 3).lineTo(LEFT + WIDTH, doc.y - 3).strokeColor('#dddddd').stroke();
  };
  doc.moveDown(0.5);
  row(columns.map((column) => column.title), true);
  for (const line of data.lines) {
    row([
      line.description ? `${line.name}\n${line.description}` : line.name,
      ...(coded ? [line.hsn ?? ''] : []),
      `${line.quantity.replace(/\.?0+$/, '')} ${line.unit}`.trim(),
      show(line.rate),
      line.taxes.map((tax) => `${tax.name} ${Number(tax.rate)}%`).join(', ') || '-',
      show(line.amount),
    ]);
  }

  const total = (label: string, value: string, bold = false) => {
    room(doc, 16);
    const y = doc.y;
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(bold ? 10 : 9);
    doc.text(label, 315, y, { width: 140 });
    doc.text(value, 455, y, { width: 90, align: 'right' });
    doc.y = y + 15;
  };
  doc.moveDown(0.5);
  total('Subtotal', show(data.subtotal));
  if (data.discountTotal !== '0.00') total('Discount', `-${show(data.discountTotal)}`);
  for (const tax of data.taxLines) total(`${tax.name} ${Number(tax.rate)}%`, show(tax.amount));
  if (data.adjustment !== '0.00') total('Adjustment', show(data.adjustment));
  total('Total', `${data.currency} ${show(data.total)}`, true);
  if ((data.path === 'invoices' || data.path === 'credit-notes') && data.settled !== '0.00') {
    total(data.path === 'invoices' ? 'Paid or credited' : 'Used or refunded', show(data.settled));
    total(data.path === 'invoices' ? 'Balance due' : 'Credit left', `${data.currency} ${show(data.balance)}`, true);
  }
  room(doc, 28);
  doc.moveDown(0.3).font('Helvetica-Oblique').fontSize(9).text(`Amount in words: ${amountInWords(data.total, data.currency)}`, LEFT, doc.y, { width: WIDTH });
  doc.font('Helvetica').fontSize(9);

  if (data.payments?.length) {
    room(doc, 40);
    doc.moveDown().font('Helvetica-Bold').text('Payments received', LEFT, doc.y, { width: WIDTH }).font('Helvetica');
    for (const payment of data.payments) {
      room(doc, 14);
      doc.text(
        [formatDate(payment.paidOn, dateFormat), `${data.currency} ${show(payment.amount)}`, payment.mode, payment.reference].filter(Boolean).join('  |  '),
        LEFT,
        doc.y,
        { width: WIDTH },
      );
    }
  }
  if (data.paymentInstructions?.length) {
    room(doc, 40);
    doc.moveDown().font('Helvetica-Bold').text('How to pay', LEFT, doc.y, { width: WIDTH });
    for (const mode of data.paymentInstructions) {
      doc.font('Helvetica-Bold').text(mode.name, LEFT, doc.y, { width: WIDTH }).font('Helvetica').text(mode.description, { width: WIDTH });
    }
  }
  if (data.payUrl) {
    room(doc, 30);
    doc.moveDown().text('Pay online: ', LEFT, doc.y, { continued: true }).fillColor('#1d4ed8').text(data.payUrl, { link: data.payUrl, underline: true });
    doc.fillColor('#000000');
  }
  for (const note of [data.notes, data.terms]) {
    if (!note) continue;
    doc.moveDown();
    doc.text(note, LEFT, doc.y, { width: WIDTH });
  }
  const signature = data.signatureImage?.match(/^data:image\/png;base64,(.+)$/)?.[1];
  // Checked again here for anything stored before the check existed.
  if (signature && pngWithin(Buffer.from(signature, 'base64'), 1200, 600)) {
    room(doc, 90);
    doc.moveDown().fontSize(8).text(`Signature${data.respondedBy ? ` of ${data.respondedBy}` : ''}`, LEFT);
    try {
      doc.image(Buffer.from(signature, 'base64'), LEFT, doc.y, { fit: [200, 60] });
    } catch {
      doc.text('(the drawn signature could not be printed)');
    }
  }
  if (data.authorisedSignature) {
    room(doc, 100);
    doc.moveDown();
    signatory(doc, data.authorisedSignature, (await companyProfile()).companyName ?? '', 345, doc.y);
  }
}

/** The company's side of a signature: its name, the picture if one was uploaded, and the title under it. */
function signatory(doc: Doc, image: string | null | undefined, company: string, x: number, y: number) {
  doc.font('Helvetica-Bold').fontSize(9).text(`For ${company}`, x, y, { width: 200 });
  const top = doc.y + 4;
  const encoded = image?.match(/^data:image\/(png|jpeg);base64,(.+)$/);
  if (encoded) {
    const bytes = Buffer.from(encoded[2], 'base64');
    // A PNG's stated size is checked before the library trusts it, and a damaged picture is left out.
    if (encoded[1] !== 'png' || pngWithin(bytes, 4000, 4000)) {
      try {
        doc.image(bytes, x, top, { fit: [160, 50] });
      } catch {
        // The block still prints, to be signed by hand.
      }
    }
  }
  doc.font('Helvetica').fontSize(9).text('Authorised signatory', x, top + 56, { width: 200 });
}

export async function statementPdf(statement: {
  company: string;
  from: string | null;
  to: string | null;
  rows: { currency: string; date: string; detail: string; charge: string; credit: string; balance: string }[];
}) {
  const doc = new PDFDocument({ size: 'A4', margin: LEFT });
  const { dateFormat } = await companyProfile();
  const period = [statement.from && `From ${formatDate(statement.from, dateFormat)}`, statement.to && `To ${formatDate(statement.to, dateFormat)}`];
  await header(doc, 'STATEMENT', period.filter((line): line is string => !!line));
  doc.font('Helvetica-Bold').fontSize(11).text(statement.company, LEFT, doc.y, { width: WIDTH });
  const columns = [
    { x: LEFT, width: 65, align: 'left' as const },
    { x: 118, width: 192, align: 'left' as const },
    { x: 312, width: 70, align: 'right' as const },
    { x: 385, width: 75, align: 'right' as const },
    { x: 463, width: 82, align: 'right' as const },
  ];
  const row = (cells: string[], bold = false) => {
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(9);
    const height = Math.max(...cells.map((cell, index) => doc.heightOfString(cell, { width: columns[index].width })));
    room(doc, height + 6);
    const y = doc.y;
    cells.forEach((cell, index) => doc.text(cell, columns[index].x, y, { width: columns[index].width, align: columns[index].align }));
    doc.y = y + height + 5;
    doc.moveTo(LEFT, doc.y - 3).lineTo(LEFT + WIDTH, doc.y - 3).strokeColor('#dddddd').stroke();
  };
  const currencies = [...new Set(statement.rows.map((item) => item.currency))];
  if (currencies.length === 0) doc.moveDown().font('Helvetica').text('Nothing to show for this period.', LEFT, doc.y);
  for (const currency of currencies) {
    const rows = statement.rows.filter((item) => item.currency === currency);
    const show = (value: string) => (value === '0.00' ? '' : grouped(value, currency));
    doc.moveDown().font('Helvetica-Bold').fontSize(10).text(currency, LEFT, doc.y);
    row(['Date', 'Entry', 'Charged', 'Paid or credited', 'Balance'], true);
    for (const item of rows) {
      row([formatDate(item.date, dateFormat), item.detail, show(item.charge), show(item.credit), grouped(item.balance, currency)]);
    }
    row(['', 'Balance at the end', '', '', grouped(rows.at(-1)!.balance, currency)], true);
  }
  return finish(doc);
}

/** A contract on the company's letterhead, with a signature block for both sides. */
export async function contractPdf(contract: {
  number: string;
  subject: string;
  customer: string;
  content: string;
  value: string;
  currency: string;
  startDate: string;
  endDate: string | null;
  status: string;
  signedName: string | null;
  signedOn: string | null;
  signedOnPaper: boolean;
  signatureImage: string | null;
  authorisedSignature: string | null;
}) {
  const doc = new PDFDocument({ size: 'A4', margin: LEFT });
  const company = await companyProfile();
  const date = (value: string | null) => formatDate(value, company.dateFormat);
  await header(doc, 'CONTRACT', [
    contract.number,
    `Start: ${date(contract.startDate)}`,
    ...(contract.endDate ? [`End: ${date(contract.endDate)}`] : []),
    ...(contract.status === 'cancelled' ? ['CANCELLED'] : []),
  ]);
  doc.font('Helvetica-Bold').fontSize(12).text(contract.subject, LEFT, doc.y, { width: WIDTH });
  doc.font('Helvetica').fontSize(9).text(`With ${contract.customer}`, { width: WIDTH });
  if (Number(contract.value) > 0) doc.text(`Value: ${contract.currency} ${grouped(contract.value, contract.currency)}`, { width: WIDTH });
  doc.moveDown().fontSize(10).text(contract.content, LEFT, doc.y, { width: WIDTH });

  room(doc, 130);
  doc.moveDown(2);
  const top = doc.y;
  doc.font('Helvetica-Bold').fontSize(9).text(`For ${contract.customer}`, LEFT, top, { width: 220 });
  const space = doc.y + 4;
  const drawn = contract.signatureImage?.match(/^data:image\/png;base64,(.+)$/)?.[1];
  if (drawn && pngWithin(Buffer.from(drawn, 'base64'), 1200, 600)) {
    try {
      doc.image(Buffer.from(drawn, 'base64'), LEFT, space, { fit: [180, 50] });
    } catch {
      // The name below still records who signed.
    }
  }
  doc.font('Helvetica').fontSize(9);
  if (contract.status === 'signed') {
    const how = contract.signedOnPaper ? 'Signed on paper' : 'Signed online';
    doc.text(`${how} by ${contract.signedName} on ${date(contract.signedOn)}`, LEFT, space + 56, { width: 220 });
  } else {
    doc.text('Signature, name and date', LEFT, space + 56, { width: 220 });
  }
  signatory(doc, contract.authorisedSignature, company.companyName ?? '', 345, top);
  return finish(doc);
}

/** One file holding each document on its own page or pages. */
export async function documentsPdf(documents: PrintedDocument[]) {
  const doc = new PDFDocument({ size: 'A4', margin: LEFT });
  const done = finish.bind(null, doc);
  for (const [index, data] of documents.entries()) {
    if (index > 0) doc.addPage();
    await draw(doc, data);
  }
  return done();
}

export async function receiptPdf(receipt: { number: string; invoice: string; customer: string; amount: string; currency: string; paidOn: string; mode: string; reference: string }) {
  const doc = new PDFDocument({ size: 'A4', margin: LEFT });
  const { dateFormat } = await companyProfile();
  await header(doc, 'RECEIPT', [receipt.number, `Date: ${formatDate(receipt.paidOn, dateFormat)}`]);
  doc.font('Helvetica').fontSize(11);
  for (const line of [
    `Received from: ${receipt.customer}`,
    `Amount: ${receipt.currency} ${grouped(receipt.amount, receipt.currency)}`,
    `In words: ${amountInWords(receipt.amount, receipt.currency)}`,
    `For invoice: ${receipt.invoice}`,
    `Method: ${receipt.mode}`,
    ...(receipt.reference ? [`Reference: ${receipt.reference}`] : []),
  ]) {
    doc.text(line, LEFT, doc.y, { width: WIDTH });
    doc.moveDown(0.5);
  }
  return finish(doc);
}

export async function salarySlipPdf(slip: {
  month: string;
  currency: string;
  person: Record<string, string | null>;
  pan: string;
  uan: string;
  bankName: string;
  bankAccount: string;
  daysInMonth: number;
  lopDays: number;
  earnings: { name: string; amount: string }[];
  deductions: { name: string; amount: string }[];
  gross: string;
  totalDeductions: string;
  net: string;
  note: string;
  status: string;
}) {
  const doc = new PDFDocument({ size: 'A4', margin: LEFT });
  const { dateFormat } = await companyProfile();
  const monthName = new Date(`${slip.month}-01T00:00:00Z`).toLocaleString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  await header(doc, 'SALARY SLIP', [monthName, ...(slip.status === 'draft' ? ['DRAFT'] : [])]);

  const details: [string, string | null][] = [
    ['Employee', slip.person.name],
    ['Employee code', slip.person.code],
    ['Designation', slip.person.designation],
    ['Department', slip.person.department],
    ['Date of joining', slip.person.joinedOn ? formatDate(slip.person.joinedOn, dateFormat) : ''],
    ['PAN', slip.pan],
    ['UAN', slip.uan],
    ['Bank', slip.bankName],
    ['Account', slip.bankAccount],
    ['Days in month', String(slip.daysInMonth)],
    ['Loss of pay days', String(slip.lopDays)],
    ['Paid days', String(slip.daysInMonth - slip.lopDays)],
  ];
  doc.fontSize(9);
  for (const [label, value] of details) {
    if (!value) continue;
    const y = doc.y;
    doc.font('Helvetica').text(label, LEFT, y, { width: 120 });
    doc.font('Helvetica-Bold').text(value, 175, y, { width: 370 });
    doc.y += 2;
  }

  const section = (title: string, lines: { name: string; amount: string }[], totalLabel: string, total: string) => {
    const row = (label: string, value: string, bold: boolean) => {
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(9);
      const height = doc.heightOfString(label, { width: 380 });
      room(doc, height + 8);
      const y = doc.y;
      doc.text(label, LEFT, y, { width: 380 });
      doc.text(value, 435, y, { width: 110, align: 'right' });
      doc.y = y + height + 6;
      doc.moveTo(LEFT, doc.y - 3).lineTo(LEFT + WIDTH, doc.y - 3).strokeColor('#dddddd').stroke();
    };
    doc.y += 14;
    row(title, `Amount (${slip.currency})`, true);
    for (const line of lines) row(line.name, line.amount, false);
    row(totalLabel, total, true);
  };
  section('Earnings', slip.earnings, 'Gross earnings', slip.gross);
  section('Deductions', slip.deductions, 'Total deductions', slip.totalDeductions);

  doc.y += 14;
  room(doc, 60);
  doc.font('Helvetica-Bold').fontSize(12).text(`Net pay: ${slip.currency} ${slip.net}`, LEFT, doc.y, { width: WIDTH });
  doc.font('Helvetica').fontSize(9);
  if (slip.note) doc.moveDown().text(slip.note, LEFT, doc.y, { width: WIDTH });
  return finish(doc);
}
