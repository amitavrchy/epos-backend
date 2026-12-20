import { allocate, basketDiscountAmount, calculateBasket, itemDiscountAmount, roundMoney, type CalcLine } from './calc.js';

const VAT20 = [{ name: 'Standard', percentage: 20 }];

const line = (over: Partial<CalcLine> = {}): CalcLine => ({ key: 'a', quantity: 1, unitPrice: 1000, priceIncTax: true, taxRates: VAT20, ...over });

describe('roundMoney', () => {
  it('rounds half away from zero', () => {
    expect(roundMoney(2.5)).toBe(3);
    expect(roundMoney(-2.5)).toBe(-3);
    expect(roundMoney(2.4999)).toBe(2);
  });
});

describe('allocate', () => {
  it('splits exactly with largest remainder', () => {
    expect(allocate(100, [1, 1, 1])).toEqual([34, 33, 33]);
    expect(allocate(10, [0, 5, 5])).toEqual([0, 5, 5]);
    expect(allocate(0, [1, 2])).toEqual([0, 0]);
    const parts = allocate(997, [333, 250, 1000]);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(997);
  });
});

describe('item discounts', () => {
  it('supports all four modes', () => {
    expect(itemDiscountAmount(1000, 1, { mode: 'percentage', value: 10 })).toBe(100);
    expect(itemDiscountAmount(1000, 1, { mode: 'amount', value: 250 })).toBe(250);
    expect(itemDiscountAmount(2000, 2, { mode: 'set_price', value: 800 })).toBe(400);
    expect(itemDiscountAmount(1000, 1, { mode: 'set_percentage', value: 80 })).toBe(200);
  });
  it('never exceeds the line value or goes negative', () => {
    expect(itemDiscountAmount(1000, 1, { mode: 'amount', value: 5000 })).toBe(1000);
    expect(itemDiscountAmount(1000, 1, { mode: 'set_price', value: 2000 })).toBe(0);
    expect(itemDiscountAmount(-1000, -1, { mode: 'percentage', value: 50 })).toBe(0);
  });
  it('basket modes', () => {
    expect(basketDiscountAmount(5000, { mode: 'set_price', value: 4000 })).toBe(1000);
    expect(basketDiscountAmount(5000, { mode: 'set_percentage', value: 90 })).toBe(500);
  });
});

describe('calculateBasket', () => {
  it('extracts tax from inclusive prices', () => {
    const r = calculateBasket([line({ unitPrice: 1200 })]);
    expect(r.total).toBe(1200);
    expect(r.taxTotal).toBe(200);
    expect(r.lines[0].exTax).toBe(1000);
  });

  it('adds tax to exclusive prices', () => {
    const r = calculateBasket([line({ unitPrice: 1000, priceIncTax: false })]);
    expect(r.total).toBe(1200);
    expect(r.taxTotal).toBe(200);
  });

  it('applies item then basket discount and allocates basket portion', () => {
    const r = calculateBasket(
      [line({ key: 'a', unitPrice: 1000, quantity: 2, discount: { mode: 'percentage', value: 10 } }), line({ key: 'b', unitPrice: 500 })],
      { mode: 'amount', value: 230 },
    );
    expect(r.subtotal).toBe(2500);
    expect(r.lines[0].discountAmount).toBe(200);
    const portions = r.lines.map((l) => l.basketDiscountPortion);
    expect(portions.reduce((a, b) => a + b, 0)).toBe(230);
    expect(r.discountTotal).toBe(430);
    expect(r.total).toBe(2070);
  });

  it('handles refunds and exchanges (negative quantities) without basket discount on them', () => {
    const r = calculateBasket([line({ key: 'ret', quantity: -1, unitPrice: 1200, nonDiscountable: true }), line({ key: 'new', unitPrice: 1500 })], { mode: 'percentage', value: 10 });
    expect(r.lines[0].total).toBe(-1200);
    expect(r.lines[0].tax).toBe(-200);
    expect(r.lines[1].basketDiscountPortion).toBe(150);
    expect(r.total).toBe(150);
  });

  it('splits combined tax groups across rates', () => {
    const r = calculateBasket([line({ unitPrice: 1000, priceIncTax: false, taxRates: [{ name: 'State', percentage: 6 }, { name: 'City', percentage: 2.875 }] })]);
    expect(r.taxTotal).toBe(89);
    expect(r.lines[0].taxes.reduce((s, t) => s + t.tax, 0)).toBe(89);
    expect(r.taxes).toHaveLength(2);
  });

  it('weighed quantities round per line', () => {
    const r = calculateBasket([line({ unitPrice: 299, quantity: 0.755, taxRates: [] })]);
    expect(r.total).toBe(226);
  });
});

it('preserves taxes for post-tax discounts on both price modes',()=>{
 for(const inc of [true,false]){
 const original=calculateBasket([line({priceIncTax:inc})])
 const result=calculateBasket([line({priceIncTax:inc})],{mode:'percentage',value:10},true)
 expect(result.taxTotal).toBe(original.taxTotal)
 expect(result.total).toBe(original.total*0.9)
 }
})
