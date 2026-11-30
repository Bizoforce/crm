// The payment gateways. Each one sends the customer to its own hosted page, so card and bank
// details never reach this system. Whether money arrived is always asked of the gateway's
// server; nothing in a return address is believed.
import { createHash } from 'node:crypto';
import { HttpError } from './http.js';
import { fromUnits, toUnits } from './money.js';

let http: typeof fetch = (...args) => fetch(...args);
/** Tests stand in for the gateways here. */
export const setGatewayHttp = (next: typeof fetch) => (http = next);

export type Mode = 'test' | 'live';
export type Config = Record<string, string>;

export interface Order {
  /** Our own id: letters and digits only, at most 25 characters. */
  reference: string;
  /** Whole minor units, such as paise. */
  minor: bigint;
  currency: string;
  description: string;
  returnUrl: string;
  /** Where a gateway that can only POST the browser back should send it. */
  postReturnUrl: string;
  name: string;
  email: string;
  phone: string;
}

/** Either a page to go to, or a form the browser has to submit. */
export type Checkout = { url: string } | { form: { action: string; fields: Record<string, string> } };

export interface Result {
  paid: boolean;
  minor?: bigint;
  currency?: string;
  paymentRef?: string;
}

export interface Gateway {
  label: string;
  recommended?: boolean;
  fields: { name: string; label: string; secret: boolean }[];
  supports: (currency: string) => boolean;
  needsPhone?: boolean;
  /** Refuses keys that plainly belong to the other mode. */
  validate?: (config: Config, mode: Mode) => string | null;
  start: (config: Config, mode: Mode, order: Order) => Promise<{ gatewayId: string; checkout: Checkout }>;
  /** `mayTake` is false when the invoice no longer needs the money; nothing further is then collected. */
  check: (config: Config, mode: Mode, gatewayId: string, mayTake: boolean) => Promise<Result>;
  test: (config: Config, mode: Mode) => Promise<void>;
}

// Currencies without two decimal places would be charged wrongly by the sums here.
const NOT_TWO_DECIMALS = new Set(['BHD', 'BIF', 'CLP', 'DJF', 'GNF', 'IQD', 'ISK', 'JOD', 'JPY', 'KMF', 'KRW', 'KWD', 'LYD', 'OMR', 'PYG', 'RWF', 'TND', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF']);
const twoDecimals = (currency: string) => !NOT_TWO_DECIMALS.has(currency);

const major = (minor: bigint) => fromUnits(minor);
const minorOf = (value: unknown) => toUnits(Number(value).toFixed(2), 2);
const basic = (user: string, password: string) => `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;

async function call(label: string, url: string, init: RequestInit = {}): Promise<any> {
  let response: Response;
  try {
    response = await http(url, { ...init, signal: AbortSignal.timeout(20_000) });
  } catch (error) {
    // Why, for the server log. Only the error's name and code: its text could repeat a request header.
    const { name, cause } = error as Error & { cause?: { code?: string; name?: string } };
    console.error(`${label} could not be reached: ${name} ${cause?.code ?? cause?.name ?? ''}`);
    throw new HttpError(502, `${label} could not be reached. Try again.`);
  }
  const body: any = await response.json().catch(() => ({}));
  if (!response.ok) {
    const said = body?.error?.description ?? body?.error?.message ?? body?.error_description ?? body?.message ?? `status ${response.status}`;
    throw new HttpError(502, `${label} refused the request: ${String(said).slice(0, 200)}`);
  }
  return body;
}

const json = (headers: Record<string, string>, body: unknown): RequestInit => ({
  method: 'POST',
  headers: { ...headers, 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

const prefixed = (value: string, mode: Mode, test: string[], live: string[], what: string) =>
  (mode === 'test' ? test : live).some((prefix) => value.startsWith(prefix)) ? null : `The ${what} does not look like a ${mode} key`;

// ---------------------------------------------------------------- Razorpay (payment links)
const razorpayAuth = (config: Config) => ({ Authorization: basic(config.keyId, config.keySecret) });

const razorpay: Gateway = {
  label: 'Razorpay',
  recommended: true,
  fields: [
    { name: 'keyId', label: 'Key ID', secret: false },
    { name: 'keySecret', label: 'Key secret', secret: true },
  ],
  supports: twoDecimals,
  validate: (config, mode) => prefixed(config.keyId, mode, ['rzp_test_'], ['rzp_live_'], 'Key ID'),
  async start(config, _mode, order) {
    const link = await call('Razorpay', 'https://api.razorpay.com/v1/payment_links', json(razorpayAuth(config), {
      amount: Number(order.minor),
      currency: order.currency,
      accept_partial: false,
      reference_id: order.reference,
      description: order.description,
      customer: { name: order.name, email: order.email || undefined, contact: order.phone || undefined },
      callback_url: order.returnUrl,
      callback_method: 'get',
      // An old link must not stay payable long after the invoice has moved on.
      expire_by: Math.floor(Date.now() / 1000) + 3 * 86_400,
    }));
    return { gatewayId: link.id, checkout: { url: link.short_url } };
  },
  async check(config, _mode, gatewayId) {
    const link = await call('Razorpay', `https://api.razorpay.com/v1/payment_links/${encodeURIComponent(gatewayId)}`, { headers: razorpayAuth(config) });
    if (link.status !== 'paid') return { paid: false };
    return { paid: true, minor: BigInt(link.amount_paid), currency: link.currency, paymentRef: link.payments?.[0]?.payment_id ?? gatewayId };
  },
  async test(config) {
    await call('Razorpay', 'https://api.razorpay.com/v1/payments?count=1', { headers: razorpayAuth(config) });
  },
};

// ---------------------------------------------------------------- Stripe (hosted checkout)
const stripeAuth = (config: Config) => ({ Authorization: `Bearer ${config.secretKey}` });

const stripe: Gateway = {
  label: 'Stripe',
  fields: [{ name: 'secretKey', label: 'Secret key', secret: true }],
  supports: twoDecimals,
  validate: (config, mode) => prefixed(config.secretKey, mode, ['sk_test_', 'rk_test_'], ['sk_live_', 'rk_live_'], 'secret key'),
  async start(config, _mode, order) {
    const form = new URLSearchParams({
      mode: 'payment',
      success_url: order.returnUrl,
      cancel_url: order.returnUrl,
      client_reference_id: order.reference,
      'line_items[0][quantity]': '1',
      'line_items[0][price_data][currency]': order.currency.toLowerCase(),
      'line_items[0][price_data][unit_amount]': String(order.minor),
      'line_items[0][price_data][product_data][name]': order.description,
      ...(order.email ? { customer_email: order.email } : {}),
    });
    const session = await call('Stripe', 'https://api.stripe.com/v1/checkout/sessions', { method: 'POST', headers: stripeAuth(config), body: form });
    return { gatewayId: session.id, checkout: { url: session.url } };
  },
  async check(config, _mode, gatewayId) {
    const session = await call('Stripe', `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(gatewayId)}`, { headers: stripeAuth(config) });
    if (session.payment_status !== 'paid') return { paid: false };
    return { paid: true, minor: BigInt(session.amount_total), currency: String(session.currency).toUpperCase(), paymentRef: session.payment_intent ?? gatewayId };
  },
  async test(config) {
    await call('Stripe', 'https://api.stripe.com/v1/balance', { headers: stripeAuth(config) });
  },
};

// ---------------------------------------------------------------- PayPal (orders)
const paypalHost = (mode: Mode) => (mode === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com');
const PAYPAL_CURRENCIES = new Set(['AUD', 'BRL', 'CAD', 'CHF', 'CZK', 'DKK', 'EUR', 'GBP', 'HKD', 'ILS', 'MXN', 'MYR', 'NOK', 'NZD', 'PHP', 'PLN', 'SEK', 'SGD', 'THB', 'USD']);

async function paypalToken(config: Config, mode: Mode) {
  const result = await call('PayPal', `${paypalHost(mode)}/v1/oauth2/token`, {
    method: 'POST',
    headers: { Authorization: basic(config.clientId, config.clientSecret) },
    body: new URLSearchParams({ grant_type: 'client_credentials' }),
  });
  return { Authorization: `Bearer ${result.access_token}` };
}

const paypal: Gateway = {
  label: 'PayPal',
  fields: [
    { name: 'clientId', label: 'Client ID', secret: false },
    { name: 'clientSecret', label: 'Client secret', secret: true },
  ],
  supports: (currency) => PAYPAL_CURRENCIES.has(currency),
  async start(config, mode, order) {
    const created = await call('PayPal', `${paypalHost(mode)}/v2/checkout/orders`, json(await paypalToken(config, mode), {
      intent: 'CAPTURE',
      purchase_units: [{ reference_id: order.reference, description: order.description, amount: { currency_code: order.currency, value: major(order.minor) } }],
      application_context: { return_url: order.returnUrl, cancel_url: order.returnUrl, user_action: 'PAY_NOW', shipping_preference: 'NO_SHIPPING' },
    }));
    const approve = created.links?.find((link: { rel: string }) => link.rel === 'approve' || link.rel === 'payer-action');
    if (!approve) throw new HttpError(502, 'PayPal did not return a payment page');
    return { gatewayId: created.id, checkout: { url: approve.href } };
  },
  async check(config, mode, gatewayId, mayTake) {
    const auth = await paypalToken(config, mode);
    const url = `${paypalHost(mode)}/v2/checkout/orders/${encodeURIComponent(gatewayId)}`;
    let order = await call('PayPal', url, { headers: auth });
    // Approval by the customer does not move money; the capture does.
    if (order.status === 'APPROVED' && mayTake) {
      order = await call('PayPal', `${url}/capture`, json({ ...auth, 'PayPal-Request-Id': gatewayId }, {}));
    }
    const capture = order.purchase_units?.[0]?.payments?.captures?.[0];
    if (order.status !== 'COMPLETED' || capture?.status !== 'COMPLETED') return { paid: false };
    return { paid: true, minor: minorOf(capture.amount.value), currency: capture.amount.currency_code, paymentRef: capture.id };
  },
  async test(config, mode) {
    await paypalToken(config, mode);
  },
};

// ---------------------------------------------------------------- Cashfree (payment links)
const cashfreeHost = (mode: Mode) => (mode === 'live' ? 'https://api.cashfree.com/pg' : 'https://sandbox.cashfree.com/pg');
const cashfreeAuth = (config: Config) => ({ 'x-client-id': config.appId, 'x-client-secret': config.secretKey, 'x-api-version': '2023-08-01' });

const cashfree: Gateway = {
  label: 'Cashfree',
  fields: [
    { name: 'appId', label: 'App ID', secret: false },
    { name: 'secretKey', label: 'Secret key', secret: true },
  ],
  supports: (currency) => currency === 'INR',
  needsPhone: true,
  async start(config, mode, order) {
    const link = await call('Cashfree', `${cashfreeHost(mode)}/links`, json(cashfreeAuth(config), {
      link_id: order.reference,
      link_amount: Number(major(order.minor)),
      link_currency: order.currency,
      link_purpose: order.description,
      link_partial_payments: false,
      link_expiry_time: new Date(Date.now() + 3 * 86_400_000).toISOString(),
      customer_details: { customer_name: order.name, customer_email: order.email || undefined, customer_phone: order.phone },
      link_meta: { return_url: order.returnUrl },
      link_notify: { send_sms: false, send_email: false },
    }));
    return { gatewayId: link.link_id, checkout: { url: link.link_url } };
  },
  async check(config, mode, gatewayId) {
    const link = await call('Cashfree', `${cashfreeHost(mode)}/links/${encodeURIComponent(gatewayId)}`, { headers: cashfreeAuth(config) });
    if (link.link_status !== 'PAID') return { paid: false };
    return { paid: true, minor: minorOf(link.link_amount_paid), currency: link.link_currency, paymentRef: String(link.cf_link_id ?? gatewayId) };
  },
  async test(config, mode) {
    // Asking for a link that does not exist answers "not found" with good keys and "unauthorised" with bad ones.
    const response = await http(`${cashfreeHost(mode)}/links/crm-key-check`, { headers: cashfreeAuth(config), signal: AbortSignal.timeout(20_000) });
    if (response.status === 401 || response.status === 403) throw new HttpError(502, 'Cashfree refused these keys');
  },
};

// ---------------------------------------------------------------- PayU (hosted form)
const sha512 = (value: string) => createHash('sha512').update(value).digest('hex');
// PayU joins its signed values with "|", so none of them may contain one.
const clean = (value: string) => value.replace(/\|/g, ' ');

async function payuVerify(config: Config, mode: Mode, txnid: string) {
  const host = mode === 'live' ? 'https://info.payu.in' : 'https://test.payu.in';
  return call('PayU', `${host}/merchant/postservice.php?form=2`, {
    method: 'POST',
    body: new URLSearchParams({
      key: config.merchantKey,
      command: 'verify_payment',
      var1: txnid,
      hash: sha512(`${config.merchantKey}|verify_payment|${txnid}|${config.salt}`),
    }),
  });
}

const payu: Gateway = {
  label: 'PayU',
  fields: [
    { name: 'merchantKey', label: 'Merchant key', secret: false },
    { name: 'salt', label: 'Salt', secret: true },
  ],
  supports: (currency) => currency === 'INR',
  needsPhone: true,
  async start(config, mode, order) {
    const fields = {
      key: config.merchantKey,
      txnid: order.reference,
      amount: major(order.minor),
      productinfo: clean(order.description),
      firstname: clean(order.name).slice(0, 60),
      email: clean(order.email),
      phone: order.phone,
      surl: order.postReturnUrl,
      furl: order.postReturnUrl,
    };
    const signed = [fields.key, fields.txnid, fields.amount, fields.productinfo, fields.firstname, fields.email];
    const hash = sha512(`${signed.join('|')}|||||||||||${config.salt}`);
    const action = mode === 'live' ? 'https://secure.payu.in/_payment' : 'https://test.payu.in/_payment';
    return { gatewayId: order.reference, checkout: { form: { action, fields: { ...fields, hash } } } };
  },
  async check(config, mode, gatewayId) {
    const result = await payuVerify(config, mode, gatewayId);
    const found = result.transaction_details?.[gatewayId];
    if (found?.status !== 'success') return { paid: false };
    return { paid: true, minor: minorOf(found.amt ?? found.transaction_amount), currency: 'INR', paymentRef: String(found.mihpayid ?? gatewayId) };
  },
  async test(config, mode) {
    const result = await payuVerify(config, mode, 'crmkeycheck');
    if (result.transaction_details === undefined) throw new HttpError(502, `PayU refused these keys: ${String(result.msg ?? '').slice(0, 200)}`);
  },
};

/** The order here is the order customers see. */
export const GATEWAYS = { razorpay, stripe, paypal, cashfree, payu } satisfies Record<string, Gateway>;
export type Provider = keyof typeof GATEWAYS;
export const PROVIDERS = Object.keys(GATEWAYS) as Provider[];
