/**
 * Basket calculation (pure). All money is integer minor units; rounding is half away from zero per line (BL082).
 *
 * Discount modes (BL012):
 *  - percentage:     value = percent taken off (10 => 10% off)
 *  - amount:         value = minor units taken off the line / basket total
 *  - set_price:      value = new unit price (item) or new basket total (basket)
 *  - set_percentage: value = percent of the original price to charge (80 => pay 80%)
 */
export type DiscountMode = 'percentage' | 'amount' | 'set_price' | 'set_percentage';
export const DISCOUNT_MODES: readonly DiscountMode[] = ['percentage', 'amount', 'set_price', 'set_percentage'];

export interface Discount {
  mode: DiscountMode;
  value: number;
  reasonId?: string | null;
}

export interface TaxRateSnapshot {
  id?: string;
  name: string;
  percentage: number;
}

export interface CalcLine {
  key: string;
  quantity: number;
  unitPrice: number;
  /** Whether unitPrice includes tax. */
  priceIncTax: boolean;
  taxRates: TaxRateSnapshot[];
  discount?: Discount | null;
  /** Lines that must not receive a basket discount share (e.g. refunds). */
  nonDiscountable?: boolean;
  /** Promotion discount (minor units off gross), applied before item and basket discounts. */
  promoDiscount?: number;
}

export interface LineResult {
  key: string;
  /** quantity x unit price, in price terms (inc or exc tax as entered). */
  gross: number;
  promoDiscount: number;
  discountAmount: number;
  basketDiscountPortion: number;
  /** gross - discounts, in price terms. */
  net: number;
  tax: number;
  exTax: number;
  /** amount charged for the line, inc tax. */
  total: number;
  taxes: Array<{ name: string; percentage: number; tax: number; id?: string }>;
}

export interface CalcResult {
  lines: LineResult[];
  subtotal: number;
  discountTotal: number;
  taxTotal: number;
  total: number;
  taxes: Array<{ name: string; percentage: number; net: number; tax: number }>;
}

/** Round half away from zero. */
export function roundMoney(n: number): number {
  return Math.sign(n) * Math.round(Math.abs(n) + 1e-9);
}

export function itemDiscountAmount(gross: number, quantity: number, d: Discount | null | undefined): number {
  if (!d || gross <= 0) return 0;
  let amount: number;
  switch (d.mode) {
    case 'percentage':
      amount = roundMoney((gross * d.value) / 100);
      break;
    case 'amount':
      amount = Math.round(d.value);
      break;
    case 'set_price':
      amount = gross - roundMoney(d.value * quantity);
      break;
    case 'set_percentage':
      amount = gross - roundMoney((gross * d.value) / 100);
      break;
    default:
      amount = 0;
  }
  return Math.min(Math.max(0, amount), gross);
}

export function basketDiscountAmount(base: number, d: Discount | null | undefined): number {
  if (!d || base <= 0) return 0;
  let amount: number;
  switch (d.mode) {
    case 'percentage':
      amount = roundMoney((base * d.value) / 100);
      break;
    case 'amount':
      amount = Math.round(d.value);
      break;
    case 'set_price':
      amount = base - Math.round(d.value);
      break;
    case 'set_percentage':
      amount = base - roundMoney((base * d.value) / 100);
      break;
    default:
      amount = 0;
  }
  return Math.min(Math.max(0, amount), base);
}

/** Splits `amount` across weights proportionally using the largest remainder method (sum is exact). */
export function allocate(amount: number, weights: number[]): number[] {
  const total = weights.reduce((s, w) => s + w, 0);
  if (amount === 0 || total <= 0) return weights.map(() => 0);
  const raw = weights.map((w) => (amount * w) / total);
  const floors = raw.map(Math.floor);
  let rest = amount - floors.reduce((s, v) => s + v, 0);
  const order = raw.map((r, i) => ({ i, frac: r - Math.floor(r) })).sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (let k = 0; rest > 0 && k < order.length; k++, rest--) floors[order[k].i] += 1;
  return floors;
}

function lineTax(net: number, incTax: boolean, rates: TaxRateSnapshot[]) {
  const totalPct = rates.reduce((s, r) => s + r.percentage, 0);
  let exTax: number;
  let tax: number;
  if (incTax) {
    exTax = roundMoney(net / (1 + totalPct / 100));
    tax = net - exTax;
  } else {
    exTax = net;
    tax = roundMoney((net * totalPct) / 100);
  }
  // Split tax over individual rates (combined tax groups), exact sum.
  const parts = rates.length > 1 && totalPct > 0 ? allocateSigned(tax, rates.map((r) => r.percentage)) : rates.map(() => tax);
  const taxes = rates.map((r, i) => ({ id: r.id, name: r.name, percentage: r.percentage, tax: rates.length > 1 ? parts[i] : tax }));
  return { exTax, tax, taxes: rates.length ? taxes : [] };
}

function allocateSigned(amount: number, weights: number[]): number[] {
  const s = Math.sign(amount);
  return allocate(Math.abs(amount), weights).map((v) => v * s);
}

export function calculateBasket(lines: CalcLine[], basketDiscount?: Discount | null,postTax=false): CalcResult {
  const stage = lines.map((l) => {
    const gross = roundMoney(l.unitPrice * l.quantity);
    const promo = gross > 0 ? Math.min(Math.max(0, Math.round(l.promoDiscount ?? 0)), gross) : 0;
    const before=postTax?lineTax(gross-promo,l.priceIncTax,l.taxRates):null
    const base=before?before.exTax+before.tax:gross-promo
    const discountAmount = itemDiscountAmount(base, l.quantity, l.discount);
    return { l, gross, promo, before, discountAmount, afterItem: base - discountAmount };
  });
  const eligible = stage.map((s) => (!s.l.nonDiscountable && s.afterItem > 0 ? s.afterItem : 0));
  const basketBase = eligible.reduce((a, b) => a + b, 0);
  const basketAmount = basketDiscountAmount(basketBase, basketDiscount);
  const portions = allocate(basketAmount, eligible);

  const results: LineResult[] = stage.map((s, i) => {
    const net = s.afterItem - portions[i];
    const t = s.before??lineTax(net, s.l.priceIncTax, s.l.taxRates);
    return {
      key: s.l.key,
      gross: s.gross,
      promoDiscount: s.promo,
      discountAmount: s.discountAmount,
      basketDiscountPortion: portions[i],
      net,
      tax: t.tax,
      exTax: s.before?net-t.tax:t.exTax,
      total: s.before?net:t.exTax+t.tax,
      taxes: t.taxes,
    };
  });

  const taxMap = new Map<string, { name: string; percentage: number; net: number; tax: number }>();
  for (const r of results) {
    for (const t of r.taxes) {
      const k = t.name + '|' + t.percentage;
      const cur = taxMap.get(k) ?? { name: t.name, percentage: t.percentage, net: 0, tax: 0 };
      cur.tax += t.tax;
      cur.net += r.exTax;
      taxMap.set(k, cur);
    }
  }
  return {
    lines: results,
    subtotal: results.reduce((s, r) => s + r.gross, 0),
    discountTotal: results.reduce((s, r) => s + r.promoDiscount + r.discountAmount + r.basketDiscountPortion, 0),
    taxTotal: results.reduce((s, r) => s + r.tax, 0),
    total: results.reduce((s, r) => s + r.total, 0),
    taxes: [...taxMap.values()],
  };
}

/** Percentage represented by a discount relative to the original amount (for role limits, BL014). */
export function discountPercent(original: number, discount: number): number {
  return original > 0 ? (discount / original) * 100 : 0;
}
