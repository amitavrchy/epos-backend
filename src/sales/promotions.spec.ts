import { describe, expect, it } from 'vitest';
import { activePriceBands, applyPromotions, bandPrice, inSchedule, localTime, type PriceBand, type Promotion } from './promotions.js';
import { calculateBasket } from './calc.js';

const now = { date: '2026-12-21', time: '12:30', dow: 1 }; // Monday lunchtime
const ctx = { now, eatOut: false, customerTypeId: null, locationId: 'loc1' };
const base = { isEnabled: true, priority: 50, scope: 'all' as const };

describe('promotions engine', () => {
  it('BOGO (buy 2 for 1): the cheapest unit is free, per product without mix and match', () => {
    const p: Promotion = { ...base, id: 'p1', name: 'BOGO', promotionType: 'x_for_y', buyQuantity: 2, payQuantity: 1, scope: 'product', productIds: ['a', 'b'] };
    const r = applyPromotions(
      [
        { key: 'A', productId: 'a', quantity: 3, unitPrice: 300 },
        { key: 'B', productId: 'b', quantity: 1, unitPrice: 200 },
      ],
      [p],
      ctx,
    );
    expect(r.discounts).toEqual({ A: 300 });
    expect(r.applied).toEqual([{ promotionId: 'p1', name: 'BOGO', amount: 300, times: 1 }]);
  });

  it('mix and match groups across products and frees the cheapest (BL016)', () => {
    const p: Promotion = { ...base, id: 'p1', name: '3 for 2', promotionType: 'x_for_y', buyQuantity: 3, payQuantity: 2, mixAndMatch: true, scope: 'category', categoryIds: ['snacks'] };
    const r = applyPromotions(
      [
        { key: 'A', productId: 'a', categoryId: 'snacks', quantity: 1, unitPrice: 150 },
        { key: 'B', productId: 'b', categoryId: 'snacks', quantity: 1, unitPrice: 100 },
        { key: 'C', productId: 'c', categoryId: 'snacks', quantity: 1, unitPrice: 120 },
        { key: 'D', productId: 'd', categoryId: 'drinks', quantity: 1, unitPrice: 50 },
      ],
      [p],
      ctx,
    );
    expect(r.discounts).toEqual({ B: 100 });
  });

  it('X for a price splits the discount over the group exactly', () => {
    const p: Promotion = { ...base, id: 'p1', name: '2 for £5', promotionType: 'x_for_price', buyQuantity: 2, price: 500, mixAndMatch: true };
    const r = applyPromotions(
      [
        { key: 'A', productId: 'a', quantity: 1, unitPrice: 350 },
        { key: 'B', productId: 'b', quantity: 1, unitPrice: 300 },
      ],
      [p],
      ctx,
    );
    expect((r.discounts.A ?? 0) + (r.discounts.B ?? 0)).toBe(150);
  });

  it('meal deal takes one from each group for the deal price', () => {
    const p: Promotion = {
      ...base,
      id: 'm',
      name: 'Meal deal',
      promotionType: 'meal_deal',
      price: 500,
      mealGroups: [
        { name: 'Main', quantity: 1, categoryIds: ['mains'] },
        { name: 'Drink', quantity: 1, productIds: ['cola', 'water'] },
      ],
    };
    const r = applyPromotions(
      [
        { key: 'S', productId: 'sand', categoryId: 'mains', quantity: 2, unitPrice: 400 },
        { key: 'C', productId: 'cola', quantity: 1, unitPrice: 200 },
      ],
      [p],
      ctx,
    );
    expect((r.discounts.S ?? 0) + (r.discounts.C ?? 0)).toBe(100);
    expect(r.applied[0].times).toBe(1);
  });

  it('applies by priority; percentage stacks unless a promotion is exclusive (BL090)', () => {
    const bogo: Promotion = { ...base, id: 'b', name: 'BOGO', priority: 1, promotionType: 'x_for_y', buyQuantity: 2, payQuantity: 1 };
    const pct: Promotion = { ...base, id: 'p', name: '10% off', priority: 2, promotionType: 'percentage', percentage: 10 };
    const lines = [{ key: 'A', productId: 'a', quantity: 2, unitPrice: 1000 }];
    expect(applyPromotions(lines, [bogo, pct], ctx).discounts.A).toBe(1000 + 100);
    expect(applyPromotions(lines, [{ ...bogo, isExclusive: true }, pct], ctx).discounts.A).toBe(1000);
    expect(applyPromotions(lines, [bogo, { ...pct, isExclusive: true }], ctx).discounts.A).toBe(1000);
  });

  it('respects schedule, dining, customer type, location and enabled flags (BL015)', () => {
    const p: Promotion = { ...base, id: 'p', name: 'Lunch', promotionType: 'percentage', percentage: 50, startTime: '12:00', endTime: '14:00', days: [1, 2, 3, 4, 5], dining: 'eat_in' };
    const lines = [{ key: 'A', productId: 'a', quantity: 1, unitPrice: 1000 }];
    expect(applyPromotions(lines, [p], ctx).discounts.A).toBe(500);
    expect(applyPromotions(lines, [p], { ...ctx, now: { ...now, time: '15:00' } }).discounts.A).toBeUndefined();
    expect(applyPromotions(lines, [p], { ...ctx, now: { ...now, dow: 0 } }).discounts.A).toBeUndefined();
    expect(applyPromotions(lines, [p], { ...ctx, eatOut: true }).discounts.A).toBeUndefined();
    expect(applyPromotions(lines, [{ ...p, customerTypeIds: ['vip'] }], ctx).discounts.A).toBeUndefined();
    expect(applyPromotions(lines, [{ ...p, customerTypeIds: ['vip'] }], { ...ctx, customerTypeId: 'vip' }).discounts.A).toBe(500);
    expect(applyPromotions(lines, [{ ...p, locationIds: ['other'] }], ctx).discounts.A).toBeUndefined();
    expect(applyPromotions(lines, [{ ...p, isEnabled: false }], ctx).discounts.A).toBeUndefined();
    expect(applyPromotions(lines, [{ ...p, startDate: '2027-01-01' }], ctx).discounts.A).toBeUndefined();
  });

  it('ignores refunds and fractional quantities', () => {
    const p: Promotion = { ...base, id: 'p', name: '10%', promotionType: 'percentage', percentage: 10 };
    const r = applyPromotions(
      [
        { key: 'R', productId: 'a', quantity: -1, unitPrice: 1000 },
        { key: 'W', productId: 'w', quantity: 0.5, unitPrice: 1000 },
      ],
      [p],
      ctx,
    );
    expect(r.discounts).toEqual({});
  });

  it('overnight windows and local time in a time zone', () => {
    expect(inSchedule({ startTime: '22:00', endTime: '02:00' }, { ...now, time: '23:30' })).toBe(true);
    expect(inSchedule({ startTime: '22:00', endTime: '02:00' }, { ...now, time: '01:00' })).toBe(true);
    expect(inSchedule({ startTime: '22:00', endTime: '02:00' }, { ...now, time: '12:00' })).toBe(false);
    const t = localTime(new Date('2026-07-01T23:30:00Z'), 'Europe/London');
    expect(t).toEqual({ date: '2026-07-02', time: '00:30', dow: 4 });
  });

  it('promotion discount feeds the calc before item discounts', () => {
    const r = calculateBasket([{ key: 'A', quantity: 2, unitPrice: 1000, priceIncTax: true, taxRates: [{ name: 'VAT', percentage: 20 }], promoDiscount: 1000, discount: { mode: 'percentage', value: 10 } }]);
    expect(r.lines[0].promoDiscount).toBe(1000);
    expect(r.lines[0].discountAmount).toBe(100);
    expect(r.total).toBe(900);
    expect(r.discountTotal).toBe(1100);
  });
});

describe('price bands', () => {
  const bands: PriceBand[] = [
    { id: 'happy', name: 'Happy hour', priority: 1, isEnabled: true, startTime: '17:00', endTime: '19:00', prices: { beer: { price: 300, eatOutPrice: 280 } } },
    { id: 'uplift', name: 'Weekend uplift', priority: 10, isEnabled: true, adjustPercentage: 10, days: [0, 6] },
    { id: 'bar2', name: 'Bar 2', priority: 5, isEnabled: true, deviceIds: ['dev2'], adjustPercentage: -20 },
  ];
  it('priority 1 wins, explicit price before adjust %, schedules and devices apply (BL018)', () => {
    const at = (time: string, dow: number, deviceId = 'dev1') => activePriceBands(bands, { now: { date: '2026-12-19', time, dow }, locationId: 'l', deviceId });
    expect(bandPrice(at('18:00', 6), 'beer', 450, false)).toEqual({ price: 300, bandId: 'happy' });
    expect(bandPrice(at('18:00', 6), 'beer', 450, true)).toEqual({ price: 280, bandId: 'happy' });
    expect(bandPrice(at('18:00', 6), 'wine', 600, false)).toEqual({ price: 660, bandId: 'uplift' });
    expect(bandPrice(at('12:00', 2), 'wine', 600, false)).toBeNull();
    expect(bandPrice(at('12:00', 2, 'dev2'), 'wine', 600, false)).toEqual({ price: 480, bandId: 'bar2' });
  });
});
