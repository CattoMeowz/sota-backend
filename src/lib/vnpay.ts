import { createHmac, timingSafeEqual } from 'node:crypto';
import { parseMoneyToMinorUnits } from './money';

export const VNPAY_SANDBOX = 'https://sandbox.vnpayment.vn/paymentv2/vpcpay.html';
export const VNPAY_SANDBOX_ORIGINS = new Set([
  'https://sandbox.vnpayment.vn',
  'https://sandbox.vnpaytest.vn',
]);
export const VNPAY_WINDOW_MS = 15 * 60 * 1000;

export type VnpayConfig = {
  merchant: string;
  secret: string;
  returnUrl: string;
  paymentUrl?: string;
};

function resolvePaymentUrl(raw?: string): string | null {
  if (!raw || !raw.trim()) return VNPAY_SANDBOX;
  try {
    const url = new URL(raw.trim());
    if (
      !VNPAY_SANDBOX_ORIGINS.has(url.origin) ||
      url.pathname !== '/paymentv2/vpcpay.html' ||
      url.search ||
      url.hash ||
      url.username ||
      url.password
    ) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

export function vnpayConfig(): VnpayConfig | null {
  const {
    VNPAY_SANDBOX_TMN_CODE: merchant,
    VNPAY_SANDBOX_HASH_SECRET: secret,
    VNPAY_SANDBOX_RETURN_URL: returnUrl,
    VNPAY_SANDBOX_PAYMENT_URL: rawPaymentUrl,
  } = process.env;
  if (!merchant || !secret || !returnUrl || !/^[A-Za-z0-9]{8}$/.test(merchant)) return null;
  const paymentUrl = resolvePaymentUrl(rawPaymentUrl);
  if (!paymentUrl) return null;
  try {
    const url = new URL(returnUrl);
    const local = ['localhost', '127.0.0.1'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
      url.pathname !== '/gio-hang/ket-qua-vnpay' || url.search || url.hash || url.username || url.password) return null;
    return { merchant, secret, returnUrl, paymentUrl };
  } catch {
    return null;
  }
}

function encode(value: string) {
  return encodeURIComponent(value).replace(/%20/g, '+');
}

function canonical(parameters: Record<string, string>) {
  return Object.keys(parameters).sort().map((key) => `${encode(key)}=${encode(parameters[key])}`).join('&');
}

function checksum(secret: string, value: string) {
  return createHmac('sha512', secret).update(value, 'utf8').digest('hex');
}

function dateInVietnam(date: Date) {
  return new Date(date.getTime() + 7 * 60 * 60 * 1000).toISOString().slice(0, 19).replace(/\D/g, '');
}

export function vnpayReturnUrl(
  config: VnpayConfig,
  pathname: '/gio-hang/ket-qua-vnpay' | '/dat-ve/ket-qua-vnpay'
) {
  return new URL(pathname, config.returnUrl).toString();
}

export function buildVnpayUrl(config: VnpayConfig, input: {
  orderId: string; total: string; ip: string; createdAt: Date; expiresAt: Date; returnUrl?: string;
}) {
  const parameters = canonical({
    vnp_Version: '2.1.0',
    vnp_Command: 'pay',
    vnp_TmnCode: config.merchant,
    vnp_Amount: parseMoneyToMinorUnits(input.total).toString(),
    vnp_CurrCode: 'VND',
    vnp_TxnRef: input.orderId.replaceAll('-', ''),
    vnp_OrderInfo: 'Thanh toan thu nghiem SOTA',
    vnp_OrderType: 'other',
    vnp_Locale: 'vn',
    vnp_ReturnUrl: input.returnUrl ?? config.returnUrl,
    vnp_IpAddr: input.ip.replace(/^::ffff:/, ''),
    vnp_CreateDate: dateInVietnam(input.createdAt),
    vnp_ExpireDate: dateInVietnam(input.expiresAt),
  });
  return `${config.paymentUrl ?? VNPAY_SANDBOX}?${parameters}&vnp_SecureHash=${checksum(config.secret, parameters)}`;
}

export function verifyVnpayIpn(query: Record<string, unknown>, config: VnpayConfig) {
  const fields: Record<string, string> = {};
  for (const [key, value] of Object.entries(query)) {
    if (!key.startsWith('vnp_') || key === 'vnp_SecureHash' || key === 'vnp_SecureHashType') continue;
    if (typeof value !== 'string') return null;
    fields[key] = value;
  }
  const signature = query.vnp_SecureHash;
  if (typeof signature !== 'string' || !/^[0-9a-f]{128}$/i.test(signature)) return null;
  const expected = Buffer.from(checksum(config.secret, canonical(fields)), 'hex');
  if (!timingSafeEqual(expected, Buffer.from(signature, 'hex')) || fields.vnp_TmnCode !== config.merchant) return null;
  const reference = fields.vnp_TxnRef;
  const amount = fields.vnp_Amount;
  const response = fields.vnp_ResponseCode;
  const status = fields.vnp_TransactionStatus;
  const transactionNo = fields.vnp_TransactionNo;
  const uuid = /^([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})$/i.exec(reference);
  if (!uuid || !/^\d{1,12}$/.test(amount) || !/^\d{2}$/.test(response) || !/^\d{2}$/.test(status)) return null;
  const paid = response === '00' && status === '00';
  if (paid && (!/^\d{1,15}$/.test(transactionNo) || transactionNo === '0')) return null;
  return { orderId: uuid.slice(1).join('-').toLowerCase(), amount: BigInt(amount), paid, transactionNo, status, response };
}
