import { hashSecret, signJwt, verifyJwt, verifySecret } from '../auth/crypto.js';
import { normalisePermissions } from '../auth/permissions.js';
import { buildReceipt } from '../sales/receipt.js';
import { ean13 } from '../catalogue/catalogue.module.js';
import { splitSql } from '../database/database.service.js';
import { sanitiseReceiptSettings } from '../setup/setup.module.js';
import { toCsv } from '../reports/reports.module.js';
import { camel, snake, toApi, validate, type EntityDef } from './entity.js';

describe('crypto', () => {
  it('hashes and verifies secrets', () => {
    const h = hashSecret('1234');
    expect(h).toMatch(/^scrypt\$/);
    expect(verifySecret('1234', h)).toBe(true);
    expect(verifySecret('4321', h)).toBe(false);
    expect(verifySecret('1234', 'garbage')).toBe(false);
  });

  it('signs and verifies JWTs, rejecting tampering and expiry', () => {
    const t = signJwt({ sub: 'u1', typ: 'user', bid: 'b1' }, 'secret-secret-secret', 60);
    expect(verifyJwt(t, 'secret-secret-secret')?.sub).toBe('u1');
    expect(verifyJwt(t, 'other-secret-secret')).toBeNull();
    const [h, , s] = t.split('.');
    const forged = h + '.' + Buffer.from(JSON.stringify({ sub: 'admin', typ: 'user', bid: 'b1', exp: 9e9 })).toString('base64url') + '.' + s;
    expect(verifyJwt(forged, 'secret-secret-secret')).toBeNull();
    expect(verifyJwt(signJwt({ sub: 'u', typ: 'user', bid: 'b' }, 'k'.repeat(20), -10), 'k'.repeat(20))).toBeNull();
  });
});

describe('entity validation', () => {
  const def: EntityDef = {
    table: 'x',
    name: 'x',
    fields: {
      name: { type: 'string', required: true, max: 5 },
      price: { type: 'money', min: 0 },
      kind: { type: 'enum', values: ['a', 'b'], immutable: true },
      colour: { type: 'colour' },
      secret: { type: 'string', readonly: true },
    },
  };
  it('maps camelCase to snake_case and validates types', () => {
    expect(validate(def, { name: 'abc', price: 100, kind: 'a', colour: '#00AAFF' }, 'create')).toEqual({ name: 'abc', price: 100, kind: 'a', colour: '#00AAFF' });
    expect(() => validate(def, { price: 1 }, 'create')).toThrow(/name is required/);
    expect(() => validate(def, { name: 'abcdef' }, 'create')).toThrow(/at most 5/);
    expect(() => validate(def, { name: 'a', price: 1.5 }, 'create')).toThrow(/minor units/);
    expect(() => validate(def, { name: 'a', kind: 'z' }, 'create')).toThrow(/one of/);
    expect(() => validate(def, { name: 'a', colour: 'blue' }, 'create')).toThrow(/hex colour/);
  });
  it('skips immutable fields on update and readonly fields always', () => {
    expect(validate(def, { kind: 'b', secret: 'x' }, 'update')).toEqual({});
  });
  it('converts case', () => {
    expect(snake('isSalePriceIncTax')).toBe('is_sale_price_inc_tax');
    expect(camel('order_channel_ids')).toBe('orderChannelIds');
    expect(toApi({ created_at: new Date(0), tab_number: 3 })).toEqual({ createdAt: '1970-01-01T00:00:00.000Z', tabNumber: 3 });
  });
});

describe('permissions', () => {
  it('normalises unknown keys and invalid limits', () => {
    const p = normalisePermissions({ canAccessTill: true, canVoidItems: 'yes', evil: true, maxRefundAmount: -5, maxItemDiscountPercentage: 10 });
    expect(p.canAccessTill).toBe(true);
    expect(p.canVoidItems).toBe(false);
    expect((p as Record<string, unknown>).evil).toBeUndefined();
    expect(p.maxRefundAmount).toBeNull();
    expect(p.maxItemDiscountPercentage).toBe(10);
  });
});

describe('misc helpers', () => {
  it('computes EAN-13 check digits', () => {
    expect(ean13('400638133393')).toBe('4006381333931');
    expect(ean13('500011263792')).toBe('5000112637922');
  });
  it('splits migrations into statements', () => {
    expect(splitSql('CREATE TABLE a (x int);\n-- note\nCREATE INDEX i ON a(x);\n')).toEqual(['CREATE TABLE a (x int)', 'CREATE INDEX i ON a(x)']);
  });
  it('validates receipt settings', () => {
    expect(sanitiseReceiptSettings({ message: 'Hi', refundDays: 14, unknown: 1 })).toEqual({ message: 'Hi', refundDays: 14 });
    expect(() => sanitiseReceiptSettings({ showTaxBreakdown: 'yes' })).toThrow();
    expect(() => sanitiseReceiptSettings({ fontSize: 'huge' })).toThrow();
  });
  it('exports CSV with quoting', () => {
    expect(toCsv([{ a: 'x,y', b: 2 }, { a: 'say "hi"', b: null }])).toBe('a,b\n"x,y",2\n"say ""hi""",');
  });
});

describe('buildReceipt', () => {
  const business = { name: 'Corner Cafe', currency: 'GBP', address1: '1 High St', town: 'Leeds', postCode: 'LS1 1AA', receiptSettings: { message: 'Thank you', refundDays: 28, groupItems: true } };
  const txn = {
    barcode: 'RECB123',
    total: 1100,
    subtotal: 1200,
    discountTotal: 100,
    changeGiven: 0,
    createdAt: '2026-12-20T10:00:00Z',
    taxes: [{ name: 'Standard', percentage: 20, tax: 183 }],
    items: [
      { id: 'a', status: 'active', name: 'Tea', quantity: 1, unitPrice: 300, lineTotal: 300, discountAmount: 0, basketDiscountPortion: 0 },
      { id: 'b', status: 'active', name: 'Tea', quantity: 1, unitPrice: 300, lineTotal: 300, discountAmount: 0, basketDiscountPortion: 0 },
      { id: 'c', status: 'active', name: 'Cake', quantity: 1, unitPrice: 500, lineTotal: 400, discountAmount: 100, basketDiscountPortion: 0 },
      { id: 'd', status: 'active', parentItemId: 'c', name: 'Cream', quantity: 1, unitPrice: 100, lineTotal: 100, discountAmount: 0, basketDiscountPortion: 0 },
      { id: 'e', status: 'voided', name: 'Coffee', quantity: 1, unitPrice: 250, lineTotal: 250, discountAmount: 0, basketDiscountPortion: 0 },
    ],
    tenders: [{ name: 'Cash', amount: 1100, changeGiven: 0 }],
  };
  it('groups items, applies settings and skips voided lines', () => {
    const r = buildReceipt(txn, business);
    expect(r.header?.businessName).toBe('Corner Cafe');
    expect(r.items).toHaveLength(2);
    expect(r.items[0]).toMatchObject({ name: 'Tea', quantity: 2, total: 6 });
    expect(r.items[1].modifiers).toEqual(['Cream +1.00']);
    expect(r.footerLines).toContain('Refunds within 28 days with this receipt');
    expect(r.barcode).toBe('RECB123');
    expect(r.currencySymbol).toBe('£');
    expect(r.taxes?.[0].amount).toBe(1.83);
  });
  it('prints a bill without payments or barcode', () => {
    const r = buildReceipt(txn, business, 'bill');
    expect(r.title).toBe('BILL');
    expect(r.payments).toEqual([]);
    expect(r.barcode).toBeUndefined();
  });
});
