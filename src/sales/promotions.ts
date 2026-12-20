/**
 * Promotions and price bands (pure; shared verbatim with the POS for offline parity).
 *
 * Promotions (F021-F023, BL015-BL017, BL090):
 *  - x_for_y      buy N pay for M (BOGO = 2 for 1); the cheapest units in each group are free
 *  - x_for_price  N for a fixed price
 *  - percentage   % off every unit in scope
 *  - meal_deal    one pick from each meal group (quantity per group) for a fixed price (F022)
 * Promotions apply in priority order (1 first). A unit is used by at most one quantity promotion; percentage
 * promotions may stack on top unless either promotion is "not to be used in conjunction" (exclusive).
 * Category scope ignores sub-categories and cannot exclude products (BL017).
 *
 * Price bands (F025, BL018): priority 1-99 (1 wins), schedules per location / device, days and times;
 * an explicit band price wins, otherwise the band's Adjust Price % applies to every product.
 */

export type PromotionType = 'x_for_y' | 'x_for_price' | 'percentage' | 'meal_deal';

export interface MealGroup {
  name: string;
  quantity: number;
  productIds?: string[];
  categoryIds?: string[];
}

export interface Promotion {
  id: string;
  name: string;
  promotionType: PromotionType;
  isEnabled: boolean;
  priority: number;
  buyQuantity?: number | null;
  payQuantity?: number | null;
  price?: number | null;
  percentage?: number | string | null;
  scope: 'all' | 'category' | 'product';
  categoryIds?: string[];
  productIds?: string[];
  mixAndMatch?: boolean;
  isExclusive?: boolean;
  startDate?: string | null;
  endDate?: string | null;
  startTime?: string | null;
  endTime?: string | null;
  days?: number[];
  dining?: 'all' | 'eat_in' | 'eat_out';
  customerTypeIds?: string[];
  locationIds?: string[];
  mealGroups?: MealGroup[];
}

export interface PromoLine {
  key: string;
  productId: string;
  categoryId?: string | null;
  /** Whole positive units only; weighed/measured and refund lines are not promoted. */
  quantity: number;
  /** Price of one unit including its options, in price terms. */
  unitPrice: number;
}

export interface LocalTime {
  /** YYYY-MM-DD */
  date: string;
  /** HH:MM */
  time: string;
  /** 0 = Sunday */
  dow: number;
}

export interface PromoContext {
  now: LocalTime;
  eatOut: boolean;
  customerTypeId?: string | null;
  locationId?: string | null;
}

export interface PromoResult {
  /** Discount per line key, minor units off the line's gross. */
  discounts: Record<string, number>;
  /** Promotion that discounted each line most. */
  lineDiscountPromotion: Record<string, string>;
  applied: Array<{ promotionId: string; name: string; amount: number; times: number }>;
}

/** Local date/time parts in a time zone (business setting); falls back to the runtime zone. */
export function localTime(at: Date, timeZone?: string | null): LocalTime {
  let parts: Record<string, string> = {};
  try {
    parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-GB', { timeZone: timeZone || undefined, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' })
        .formatToParts(at)
        .map((p) => [p.type, p.value]),
    );
  } catch {
    return localTime(at, null);
  }
  const dow = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday);
  return { date: parts.year + '-' + parts.month + '-' + parts.day, time: parts.hour + ':' + parts.minute, dow };
}

/** Shared schedule check: date window, days enabled, time window (overnight windows allowed). */
export function inSchedule(s: { startDate?: string | null; endDate?: string | null; startTime?: string | null; endTime?: string | null; days?: number[] | null }, now: LocalTime): boolean {
  const d = (v?: string | null) => (v ? String(v).slice(0, 10) : '');
  if (d(s.startDate) && now.date < d(s.startDate)) return false;
  if (d(s.endDate) && now.date > d(s.endDate)) return false;
  if (s.days && s.days.length && !s.days.includes(now.dow)) return false;
  const from = s.startTime || '';
  const to = s.endTime || '';
  if (from && to) return from <= to ? now.time >= from && now.time < to : now.time >= from || now.time < to;
  if (from) return now.time >= from;
  if (to) return now.time < to;
  return true;
}

export function promotionActive(p: Promotion, ctx: PromoContext): boolean {
  if (!p.isEnabled) return false;
  if (!inSchedule(p, ctx.now)) return false;
  if (p.dining === 'eat_in' && ctx.eatOut) return false;
  if (p.dining === 'eat_out' && !ctx.eatOut) return false;
  if (p.customerTypeIds?.length && (!ctx.customerTypeId || !p.customerTypeIds.includes(ctx.customerTypeId))) return false;
  if (p.locationIds?.length && (!ctx.locationId || !p.locationIds.includes(ctx.locationId))) return false;
  return true;
}

interface Unit {
  key: string;
  productId: string;
  categoryId?: string | null;
  price: number;
  discount: number;
  /** promotion id of the quantity promotion that used this unit */
  usedBy?: string;
  exclusiveTouched: boolean;
  touched: boolean;
}

const inScope = (p: { scope: Promotion['scope']; productIds?: string[]; categoryIds?: string[] }, u: Unit) =>
  p.scope === 'all' || (p.scope === 'product' && (p.productIds ?? []).includes(u.productId)) || (p.scope === 'category' && !!u.categoryId && (p.categoryIds ?? []).includes(u.categoryId));

const round = (n: number) => Math.sign(n) * Math.round(Math.abs(n) + 1e-9);

/** Splits an amount over weights (largest remainder; exact sum). */
function split(amount: number, weights: number[]): number[] {
  const total = weights.reduce((s, w) => s + w, 0);
  if (amount <= 0 || total <= 0) return weights.map(() => 0);
  const raw = weights.map((w) => (amount * w) / total);
  const out = raw.map(Math.floor);
  let rest = amount - out.reduce((s, v) => s + v, 0);
  const order = raw.map((r, i) => ({ i, f: r - Math.floor(r) })).sort((a, b) => b.f - a.f || a.i - b.i);
  for (let k = 0; rest > 0 && k < order.length; k++, rest--) out[order[k].i] += 1;
  return out;
}

export function applyPromotions(lines: PromoLine[], promotions: Promotion[], ctx: PromoContext): PromoResult {
  const units: Unit[] = [];
  for (const l of lines) {
    if (!(l.quantity > 0) || !Number.isInteger(l.quantity) || l.unitPrice <= 0) continue;
    for (let i = 0; i < l.quantity; i++) units.push({ key: l.key, productId: l.productId, categoryId: l.categoryId, price: l.unitPrice, discount: 0, exclusiveTouched: false, touched: false });
  }
  const applied: PromoResult['applied'] = [];
  const active = promotions.filter((p) => promotionActive(p, ctx)).sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name));
  const perLinePromo = new Map<string, Map<string, number>>();
  const credit = (u: Unit, promoId: string, amount: number) => {
    if (amount <= 0) return;
    u.discount += amount;
    const m = perLinePromo.get(u.key) ?? new Map<string, number>();
    m.set(promoId, (m.get(promoId) ?? 0) + amount);
    perLinePromo.set(u.key, m);
  };

  for (const p of active) {
    const exclusive = !!p.isExclusive;
    const usable = (u: Unit) => !u.exclusiveTouched && (!exclusive || !u.touched);
    let amount = 0;
    let times = 0;
    const mark = (u: Unit, consume: boolean) => {
      u.touched = true;
      if (exclusive) u.exclusiveTouched = true;
      if (consume) u.usedBy = p.id;
    };

    if (p.promotionType === 'percentage') {
      const pct = Number(p.percentage ?? 0);
      if (pct <= 0) continue;
      for (const u of units) {
        if (!inScope(p, u) || !usable(u)) continue;
        const d = Math.min(u.price - u.discount, round(((u.price - u.discount) * Math.min(pct, 100)) / 100));
        if (d <= 0) continue;
        credit(u, p.id, d);
        mark(u, false);
        amount += d;
        times += 1;
      }
    } else if (p.promotionType === 'x_for_y' || p.promotionType === 'x_for_price') {
      const n = Number(p.buyQuantity ?? 0);
      if (n < 1) continue;
      const pool = units.filter((u) => inScope(p, u) && usable(u) && !u.usedBy && u.discount === 0);
      // Without mix and match each product forms its own groups.
      const buckets = new Map<string, Unit[]>();
      for (const u of pool) {
        const k = p.mixAndMatch ? '*' : u.productId;
        buckets.set(k, [...(buckets.get(k) ?? []), u]);
      }
      for (const bucket of buckets.values()) {
        bucket.sort((a, b) => b.price - a.price);
        for (let i = 0; i + n <= bucket.length; i += n) {
          const group = bucket.slice(i, i + n);
          let disc = 0;
          let parts: number[] = [];
          if (p.promotionType === 'x_for_y') {
            const pay = Math.max(0, Math.min(n, Number(p.payQuantity ?? n)));
            // the cheapest (n - pay) units are free (BL016)
            parts = group.map((u, idx) => (idx >= pay ? u.price : 0));
            disc = parts.reduce((s, v) => s + v, 0);
          } else {
            const sum = group.reduce((s, u) => s + u.price, 0);
            disc = Math.max(0, sum - Number(p.price ?? sum));
            parts = split(disc, group.map((u) => u.price));
          }
          if (disc <= 0) continue;
          group.forEach((u, idx) => {
            credit(u, p.id, parts[idx]);
            mark(u, true);
          });
          amount += disc;
          times += 1;
        }
      }
    } else if (p.promotionType === 'meal_deal') {
      const groups = (p.mealGroups ?? []).filter((g) => g.quantity > 0);
      if (!groups.length || p.price === null || p.price === undefined) continue;
      for (;;) {
        const picked: Unit[] = [];
        let complete = true;
        for (const g of groups) {
          const candidates = units
            .filter((u) => !picked.includes(u) && usable(u) && !u.usedBy && u.discount === 0 && (g.productIds?.includes(u.productId) || (u.categoryId && g.categoryIds?.includes(u.categoryId))))
            .sort((a, b) => b.price - a.price)
            .slice(0, g.quantity);
          if (candidates.length < g.quantity) {
            complete = false;
            break;
          }
          picked.push(...candidates);
        }
        if (!complete) break;
        const sum = picked.reduce((s, u) => s + u.price, 0);
        const disc = Math.max(0, sum - Number(p.price));
        if (disc <= 0) break;
        const parts = split(disc, picked.map((u) => u.price));
        picked.forEach((u, idx) => {
          credit(u, p.id, parts[idx]);
          mark(u, true);
        });
        amount += disc;
        times += 1;
      }
    }
    if (amount > 0) applied.push({ promotionId: p.id, name: p.name, amount, times });
  }

  const discounts: Record<string, number> = {};
  for (const u of units) if (u.discount > 0) discounts[u.key] = (discounts[u.key] ?? 0) + u.discount;
  const lineDiscountPromotion: Record<string, string> = {};
  for (const [key, m] of perLinePromo) lineDiscountPromotion[key] = [...m.entries()].sort((a, b) => b[1] - a[1])[0][0];
  return { discounts, lineDiscountPromotion, applied };
}

// ------------------------------------------------------------------ price bands

export interface PriceBand {
  id: string;
  name: string;
  priority: number;
  isEnabled: boolean;
  adjustPercentage?: number | string | null;
  locationIds?: string[];
  deviceGroup?: string | null;
  deviceIds?: string[];
  days?: number[];
  startTime?: string | null;
  endTime?: string | null;
  startDate?: string | null;
  endDate?: string | null;
  /** productId -> explicit prices */
  prices?: Record<string, { price: number; eatOutPrice?: number | null }>;
}

export function activePriceBands(bands: PriceBand[], ctx: { now: LocalTime; locationId?: string | null; deviceId?: string | null; deviceGroup?: string | null }): PriceBand[] {
  return bands
    .filter(
      (b) =>
        b.isEnabled &&
        inSchedule(b, ctx.now) &&
        (!b.locationIds?.length || (!!ctx.locationId && b.locationIds.includes(ctx.locationId))) &&
        (!b.deviceGroup || b.deviceGroup === ctx.deviceGroup) &&
        (!b.deviceIds?.length || (!!ctx.deviceId && b.deviceIds.includes(ctx.deviceId))),
    )
    .sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name));
}

/** Price for a product under the active bands; null when no band changes it. */
export function bandPrice(active: PriceBand[], productId: string, basePrice: number, eatOut: boolean): { price: number; bandId: string } | null {
  for (const b of active) {
    const explicit = b.prices?.[productId];
    if (explicit) {
      const v = eatOut && explicit.eatOutPrice !== null && explicit.eatOutPrice !== undefined ? explicit.eatOutPrice : explicit.price;
      return { price: v, bandId: b.id };
    }
    const pct = Number(b.adjustPercentage ?? 0);
    if (pct) return { price: Math.max(0, round((basePrice * (100 + pct)) / 100)), bandId: b.id };
  }
  return null;
}
