import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildVnpayUrl, VNPAY_SANDBOX, vnpayConfig } from '../../src/lib/vnpay';

describe('vnpayConfig and buildVnpayUrl', () => {
  beforeEach(() => {
    vi.stubEnv('VNPAY_SANDBOX_TMN_CODE', 'ABCD1234');
    vi.stubEnv('VNPAY_SANDBOX_HASH_SECRET', 'test-secret-key');
    vi.stubEnv('VNPAY_SANDBOX_RETURN_URL', 'https://frontend.example/gio-hang/ket-qua-vnpay');
    vi.stubEnv('VNPAY_SANDBOX_PAYMENT_URL', '');
  });

  afterEach(() => vi.unstubAllEnvs());

  it('defaults paymentUrl to the legacy sandbox endpoint when unset', () => {
    const config = vnpayConfig();
    expect(config?.paymentUrl).toBe(VNPAY_SANDBOX);
    const url = new URL(
      buildVnpayUrl(config!, {
        orderId: 'ec90895e-efa1-4f6a-8f88-63c340e4de61',
        total: '80000.00',
        ip: '127.0.0.1',
        createdAt: new Date('2026-12-22T07:00:00Z'),
        expiresAt: new Date('2026-12-22T07:15:00Z'),
      })
    );
    expect(url.origin).toBe('https://sandbox.vnpayment.vn');
  });

  it('accepts the new sandbox.vnpaytest.vn payment endpoint', () => {
    const newUrl = 'https://sandbox.vnpaytest.vn/paymentv2/vpcpay.html';
    vi.stubEnv('VNPAY_SANDBOX_PAYMENT_URL', newUrl);
    const config = vnpayConfig();
    expect(config?.paymentUrl).toBe(newUrl);
    const url = new URL(
      buildVnpayUrl(config!, {
        orderId: 'ec90895e-efa1-4f6a-8f88-63c340e4de61',
        total: '80000.00',
        ip: '127.0.0.1',
        createdAt: new Date('2026-12-22T07:00:00Z'),
        expiresAt: new Date('2026-12-22T07:15:00Z'),
      })
    );
    expect(url.origin).toBe('https://sandbox.vnpaytest.vn');
    expect(url.pathname).toBe('/paymentv2/vpcpay.html');
  });

  it('rejects untrusted or malformed payment URLs', () => {
    for (const invalid of [
      'https://evil.example/paymentv2/vpcpay.html',
      'https://sandbox.vnpaytest.vn.example/paymentv2/vpcpay.html',
      'https://sandbox.vnpaytest.vn/other',
      'https://user@sandbox.vnpaytest.vn/paymentv2/vpcpay.html',
      'https://sandbox.vnpaytest.vn/paymentv2/vpcpay.html?foo=bar',
      'not-a-url',
    ]) {
      vi.stubEnv('VNPAY_SANDBOX_PAYMENT_URL', invalid);
      expect(vnpayConfig()).toBeNull();
    }
  });
});

