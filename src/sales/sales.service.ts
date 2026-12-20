import {rewards} from '../customers/accounts.js'
import {areaModifiers,siteRules,scopedRules} from '../setup/sites.js'
import {accountTender,earn} from '../customers/accounts.js';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { randomInt } from 'node:crypto';
import { DatabaseService, type Queryable, type Row } from '../database/database.service.js';
import { AuditService } from '../audit/audit.service.js';
import { type AuthContext, assertPermission } from '../auth/auth-context.js';
import { isUuid, toApi } from '../common/entity.js';
import { applyStockChange } from '../inventory/stock.js';
import { calculateBasket, DISCOUNT_MODES, discountPercent, roundMoney, type CalcLine, type Discount, type TaxRateSnapshot } from './calc.js';
import { defaultTaxGroup } from '../catalogue/catalogue.module.js';
import { activePriceBands, applyPromotions, bandPrice, localTime, type PriceBand, type Promotion } from './promotions.js';

export type DiningOption = 'eat_in' | 'take_away' | 'delivery';
const DINING: readonly DiningOption[] = ['eat_in', 'take_away', 'delivery'];

/** Service charge (F115): % of the total for eat-in orders, optionally only from a covers threshold. Untaxed, not discounted. */
export function serviceChargeFor(biz: Row, t: { dining: string; covers: number | null | undefined; disabled: boolean }, total: number): number {
  const pct = Number(biz.service_charge_percentage ?? 0);
  if (!pct || t.disabled || t.dining !== 'eat_in' || total <= 0) return 0;
  const threshold = Number(biz.service_charge_covers_threshold ?? 0);
  if (threshold > 0 && (t.covers ?? 0) < threshold) return 0;
  return roundMoney((total * pct) / 100);
}

export interface DraftLineInput {
  id?: string;
  productId?: string;
  quantity: number;
  unitPrice?: number;
  discount?: Discount | null;
  refundReasonId?: string | null;
  originalItemId?: string | null;
  notes?: string | null;
  options?: Array<{ groupId: string; optionId: string }>;
  /** Misc product (F006): open item with a custom name and price. */
  misc?: { name: string; unitPrice: number; taxGroupId?: string | null };
}

export interface DraftInput {
  clientRef?: string;
  customerId?: string | null;
  diningOption?: DiningOption;
  tableId?: string | null;
  tabNumber?: number | null;
  tabName?: string | null;
  tabSpendLimit?: number | null;
  covers?: number | null;
  lines: DraftLineInput[];
  basketDiscount?: Discount | null;
  notes?: string | null;
  action?: 'save' | 'order' | 'hold';
  /** Tax exempt sale (F030): exemptable products are sold without tax. */
  taxExempt?: boolean;
  /** Remove the service charge (F115, role permission). */
  serviceChargeDisabled?: boolean;
}

export interface PayInput {
  tenderTypeId: string;
  amount: number;
  idempotencyKey?: string;
  provider?: string;
  providerRef?: string;
  last4?: string;
  surcharge?:number;
  holdReference?:string;
  noteCode?:string;
  tip?:number;
}

interface PricedLine {
  input: DraftLineInput;
  existing?: Row;
  product?: Row;
  /** Product id when no product row was loaded (refund of an original line). */
  productId?: string | null;
  name: string;
  quantity: number;
  unitPrice: number;
  priceIncTax: boolean;
  taxGroupId: string | null;
  taxRates: TaxRateSnapshot[];
  costPrice: number;
  categoryId: string | null;
  exemptable?: boolean;
  isMisc?: boolean;
  courseId?: string | null;
  containerFee?:number;
  priceBandId?: string | null;
  children: Array<{ existingId?: string; name: string; unitPrice: number; productId: string | null; groupId: string; optionId: string; taxRates: TaxRateSnapshot[]; taxGroupId: string | null; priceIncTax: boolean }>;
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Loads promotions and price bands (with explicit prices) for a business in the shared engine shape. */
export async function loadPricingRules(q: Queryable, businessId: string,locationId?:string): Promise<{ promotions: Promotion[]; priceBands: PriceBand[] }> {
  const area=await siteRules(q,businessId,locationId)
  const promos=await q.query('SELECT *, start_date::text AS start_date_txt, end_date::text AS end_date_txt FROM promotions WHERE business_id = $1 AND is_enabled ORDER BY priority, name', [businessId]);
  const bands=await q.query('SELECT *, start_date::text AS start_date_txt, end_date::text AS end_date_txt FROM price_bands WHERE business_id = $1 AND is_enabled ORDER BY priority, name', [businessId]);
  const prices=await q.query('SELECT price_band_id, product_id, price, eat_out_price FROM price_band_prices WHERE business_id = $1', [businessId]);
  const byBand = new Map<string, Record<string, { price: number; eatOutPrice: number | null }>>();
  for (const r of prices) {
    const m = byBand.get(r.price_band_id) ?? {};
    m[r.product_id] = { price: r.price, eatOutPrice: r.eat_out_price };
    byBand.set(r.price_band_id, m);
  }
  return {
    promotions: scopedRules(promos,area,'promotion').map(({ start_date_txt, end_date_txt, ...r }) => ({ ...(toApi(r) as Promotion), startDate: start_date_txt ?? null, endDate: end_date_txt ?? null, percentage: r.percentage === null ? null : Number(r.percentage) })),
    priceBands: scopedRules(bands,area,'band').map(({ start_date_txt, end_date_txt, ...r }) => ({
      ...(toApi(r) as PriceBand),
      startDate: start_date_txt ?? null,
      endDate: end_date_txt ?? null,
      adjustPercentage: r.adjust_percentage === null ? null : Number(r.adjust_percentage),
      prices: byBand.get(r.id) ?? {},
    })),
  };
}

@Injectable()
export class SalesService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  // ---------------------------------------------------------------- reads

  async get(ctx: AuthContext, id: string, q: Queryable = this.db): Promise<Row> {
    if (!isUuid(id)) throw new NotFoundException('transaction not found');
    const [t] = await q.query(
      `SELECT t.*,c.voucher_balance,c.stamps,c.minutes, c.max_credit, c.current_balance, c.current_points, c.customer_type_id, s.name AS staff_name, c.forename || ' ' || coalesce(c.surname, '') AS customer_name, st.name AS table_name, d.name AS device_name, l.name AS location_name
         FROM transactions t LEFT JOIN staff s ON s.id = t.staff_id LEFT JOIN customers c ON c.id = t.customer_id
         LEFT JOIN seating_tables st ON st.id = t.table_id LEFT JOIN devices d ON d.id = t.device_id LEFT JOIN locations l ON l.id = t.location_id
        WHERE t.id = $1 AND t.business_id = $2`,
      [id, ctx.businessId],
    );
    if (!t) throw new NotFoundException('transaction not found');
    const items = await q.query('SELECT * FROM transaction_items WHERE transaction_id = $1 ORDER BY sort, created_at', [id]);
    const tenders = await q.query('SELECT * FROM tenders WHERE transaction_id = $1 ORDER BY created_at', [id]);
    const gifts=items.some(i=>i.gift_card)&&t.status==='completed'?(await q.query('SELECT g.barcode,g.issued FROM gift_cards g JOIN transaction_items i ON i.id=g.item_id WHERE i.transaction_id=$1 AND g.business_id=$2 AND NOT g.revoked',[id,ctx.businessId])):[]
    return { ...toApi(t), gifts, items: items.map((i) => toApi(i)), tenders: tenders.map((x) => toApi(x)), balance: t.total - t.paid };
  }

  async list(ctx: AuthContext, f: { status?: string; from?: string; to?: string; locationId?: string; deviceId?: string; staffId?: string; limit?: number; offset?: number }) {
    const params: unknown[] = [ctx.businessId];
    const conds = ['t.business_id = $1'];
    const add = (sql: string, v: unknown) => {
      params.push(v);
      conds.push(sql.replace('?', '$' + params.length));
    };
    if (f.status) add('t.status = ANY(?)', f.status.split(','));
    if (f.from) add('coalesce(t.completed_at, t.created_at) >= ?', f.from);
    if (f.to) add('coalesce(t.completed_at, t.created_at) < ?', f.to);
    if (isUuid(f.locationId)) add('t.location_id = ?', f.locationId);
    if (isUuid(f.deviceId)) add('t.device_id = ?', f.deviceId);
    if (isUuid(f.staffId)) add('t.staff_id = ?', f.staffId);
    const limit = Math.min(Math.max(1, Number(f.limit) || 100), 1000);
    const offset = Math.max(0, Number(f.offset) || 0);
    const rows = await this.db.query(
      `SELECT t.*, s.name AS staff_name, st.name AS table_name, d.name AS device_name, l.name AS location_name,
              trim(coalesce(c.forename,'') || ' ' || coalesce(c.surname,'')) AS customer_name, count(*) OVER() AS total_count
         FROM transactions t LEFT JOIN staff s ON s.id = t.staff_id LEFT JOIN seating_tables st ON st.id = t.table_id
         LEFT JOIN devices d ON d.id = t.device_id LEFT JOIN locations l ON l.id = t.location_id LEFT JOIN customers c ON c.id = t.customer_id
        WHERE ${conds.join(' AND ')} ORDER BY coalesce(t.completed_at, t.created_at) DESC LIMIT ${limit} OFFSET ${offset}`,
      params,
    );
    return { total: rows[0]?.total_count ?? 0, items: rows.map(({ total_count: _c, ...r }) => toApi(r)) };
  }

  /** Receipt barcode lookup (F010, BL007) with refundable quantities per line. */
  async byBarcode(ctx: AuthContext, barcode: string) {
    const [t] = await this.db.query('SELECT id FROM transactions WHERE business_id = $1 AND upper(barcode) = upper($2)', [ctx.businessId, String(barcode).trim()]);
    if (!t) throw new NotFoundException('no transaction with receipt code ' + barcode);
    const txn = await this.get(ctx, t.id);
    const refunded = await this.refundedQuantities(this.db, txn.items.map((i: Row) => i.id));
    return {
      ...txn,
      items: txn.items.map((i: Row) => ({ ...i, refundedQuantity: refunded.get(i.id) ?? 0, refundableQuantity: i.status === 'active' && i.quantity > 0 && !i.parentItemId ? Math.max(0, Number(i.quantity) - (refunded.get(i.id) ?? 0)) : 0 })),
    };
  }

  async activeForTable(ctx: AuthContext, tableId: string) {
    if (!isUuid(tableId)) throw new NotFoundException('table not found');
    const [t] = await this.db.query(`SELECT id FROM transactions WHERE business_id = $1 AND table_id = $2 AND status IN ('open','held','ordered') ORDER BY created_at LIMIT 1`, [
      ctx.businessId,
      tableId,
    ]);
    return t ? this.get(ctx, t.id) : null;
  }

  /** Open tabs and table orders for the till's location (tabs screen, S004). */
  async assignedTabs(ctx: AuthContext, locationId?: string) {
    const loc = ctx.locationId ?? locationId;
    const rows = await this.db.query(
      `SELECT t.id, t.tab_number, t.tab_name, t.table_id, st.name AS table_name, t.total, t.paid, t.status, t.covers, t.created_at, t.staff_id, s.name AS staff_name, t.tab_spend_limit, t.service_stage_id, t.service_stage_at
         FROM transactions t LEFT JOIN seating_tables st ON st.id = t.table_id LEFT JOIN staff s ON s.id = t.staff_id
        WHERE t.business_id = $1 AND t.location_id = $2 AND t.status IN ('held','ordered') AND (t.tab_number IS NOT NULL OR t.table_id IS NOT NULL)
        ORDER BY t.tab_number NULLS LAST, st.name`,
      [ctx.businessId, loc],
    );
    return rows.map((r) => toApi(r));
  }

  // ---------------------------------------------------------------- drafts

  private assertDiscount(d: Discount | null | undefined, label: string) {
    if (!d) return;
    if (!DISCOUNT_MODES.includes(d.mode)) throw new BadRequestException(label + '.mode must be one of ' + DISCOUNT_MODES.join(', '));
    if (typeof d.value !== 'number' || !Number.isFinite(d.value) || d.value < 0) throw new BadRequestException(label + '.value must be a non-negative number');
    if ((d.mode === 'percentage' || d.mode === 'set_percentage') && d.value > 100) throw new BadRequestException(label + '.value must be <= 100');
  }

  private async device(ctx: AuthContext, q: Queryable) {
    if (!ctx.deviceId) throw new ForbiddenException('sales are recorded from a till device');
    const [d] = await q.query('SELECT * FROM devices WHERE id = $1 AND business_id = $2 FOR UPDATE', [ctx.deviceId, ctx.businessId]);
    if (!d?.is_enabled) throw new ForbiddenException('device is disabled');
    return d;
  }

  async openEndOfDay(ctx: AuthContext, q: Queryable): Promise<Row | undefined> {
    const [e] = await q.query(`SELECT * FROM end_of_days WHERE device_id = $1 AND business_id = $2 AND status = 'open' FOR UPDATE`, [ctx.deviceId, ctx.businessId]);
    return e;
  }

  private async taxSnapshot(q: Queryable, businessId: string, groupId: string | null, cache: Map<string, TaxRateSnapshot[]>): Promise<TaxRateSnapshot[]> {
    if (!groupId) return [];
    const hit = cache.get(groupId);
    if (hit) return hit;
    const [g] = await q.query('SELECT tax_rate_ids FROM tax_groups WHERE id = $1 AND business_id = $2', [groupId, businessId]);
    const rates = g ? await q.query('SELECT id, name, percentage FROM tax_rates WHERE id = ANY($1) AND business_id = $2 ORDER BY name', [g.tax_rate_ids, businessId]) : [];
    const snap = rates.map((r) => ({ id: r.id as string, name: r.name as string, percentage: Number(r.percentage) }));
    cache.set(groupId, snap);
    return snap;
  }

  private async refundedQuantities(q: Queryable, itemIds: string[]): Promise<Map<string, number>> {
    if (!itemIds.length) return new Map();
    const rows = await q.query(
      `SELECT ti.original_item_id, sum(-ti.quantity) AS qty FROM transaction_items ti JOIN transactions t ON t.id = ti.transaction_id
        WHERE ti.original_item_id = ANY($1) AND ti.status = 'active' AND t.status <> 'cancelled' GROUP BY ti.original_item_id`,
      [itemIds],
    );
    return new Map(rows.map((r) => [r.original_item_id as string, Number(r.qty)]));
  }

  /** Creates (id undefined) or updates a transaction from the till basket. */
  async saveDraft(ctx: AuthContext, input: DraftInput, id?: string): Promise<Row> {
    if (!input || !Array.isArray(input.lines)) throw new BadRequestException('lines must be an array');
    if (input.lines.length > 500) throw new BadRequestException('too many lines');
    if(input.lines.reduce((n,l)=>n+Math.max(0,Number(l?.quantity)),0)>10000) throw new BadRequestException('basket exceeds 10000 units');
    const action = input.action ?? 'save';
    if (!['save', 'order', 'hold'].includes(action)) throw new BadRequestException('action must be save, order or hold');
    this.assertDiscount(input.basketDiscount, 'basketDiscount');

    const result = await this.db.tx(async (q) => {
      const device = await this.device(ctx, q);
      const eod = await this.openEndOfDay(ctx, q);
      if (!eod) throw new ConflictException({ code: 'TILL_NOT_OPEN', message: 'the till is closed; enter the opening float to start a new day' });

      let txn: Row | undefined;
      if (id) {
        if (!isUuid(id)) throw new NotFoundException('transaction not found');
        [txn] = await q.query('SELECT * FROM transactions WHERE id = $1 AND business_id = $2 FOR UPDATE', [id, ctx.businessId]);
        if (!txn) throw new NotFoundException('transaction not found');
        if (!['open', 'held', 'ordered'].includes(txn.status)) throw new ConflictException('transaction is ' + txn.status + ' and cannot be changed');
        if (txn.paid !== 0) throw new ConflictException('transaction is partially paid; finish or refund the payment first');
        // F109: an unsaved (open) basket stays locked to the staff member who started it.
        if (txn.status === 'open' && txn.staff_id && ctx.staffId && txn.staff_id !== ctx.staffId && ctx.permissions?.isAdminOnTill !== true)
          throw new ConflictException({ code: 'LOCKED', message: 'this basket is locked to another staff member until it is saved' });
      } else if (input.clientRef) {
        const [dup] = await q.query('SELECT id FROM transactions WHERE business_id = $1 AND client_ref = $2', [ctx.businessId, input.clientRef]);
        if (dup) throw new ConflictException({ code: 'DUPLICATE_CLIENT_REF', message: 'transaction already exists', id: dup.id });
      }
      const [location] = await q.query('SELECT * FROM locations WHERE id = $1', [device.location_id]);
      const [biz] = await q.query('SELECT * FROM businesses WHERE id = $1', [ctx.businessId]);

      // Dining option (BL063): cannot change once the order has been sent.
      const dining: DiningOption = input.diningOption ?? txn?.dining_option ?? device.default_dining_option;
      if (!DINING.includes(dining)) throw new BadRequestException('diningOption must be eat_in, take_away or delivery');
      const existingItems = txn ? await q.query('SELECT * FROM transaction_items WHERE transaction_id = $1 ORDER BY sort', [txn.id]) : [];
      const anyOrdered = existingItems.some((i) => i.ordered_at);
      if (txn && anyOrdered && dining !== txn.dining_option) throw new ConflictException('dining option cannot be changed after ordering');
      const priceMode = dining === 'eat_in' ? device.price_mode : 'eat_out';

      // Customer
      const customerId = input.customerId === undefined ? (txn?.customer_id ?? null) : input.customerId;
      if (customerId && customerId !== txn?.customer_id) {
        assertPermission(ctx, 'canManuallySelectCustomer', 'select a customer');
        const [c] = await q.query('SELECT id FROM customers WHERE id = $1 AND business_id = $2', [customerId, ctx.businessId]);
        if (!c) throw new BadRequestException('customer not found');
      }

      // Table / tab (F106, F107, BL057)
      const tableId = input.tableId === undefined ? (txn?.table_id ?? null) : input.tableId;
      const tabNumber = input.tabNumber === undefined ? (txn?.tab_number ?? null) : input.tabNumber;
      if(action==='order'&&biz.must_order_on_tab&&!tabNumber)throw new BadRequestException('Select a tab before ordering')
      if (tableId) {
        if (!isUuid(tableId)) throw new BadRequestException('tableId must be a UUID');
        assertPermission(ctx, 'canAccessTablePlan', 'use tables');
        const [tb] = await q.query(
          'SELECT st.id FROM seating_tables st JOIN seating_areas sa ON sa.id = st.seating_area_id WHERE st.id = $1 AND st.business_id = $2 AND sa.location_id = $3',
          [tableId, ctx.businessId, location.id],
        );
        if (!tb) throw new BadRequestException('table not found at this location');
        const [busy] = await q.query(`SELECT id FROM transactions WHERE table_id = $1 AND status IN ('open','held','ordered') AND id <> $2`, [tableId, txn?.id ?? '00000000-0000-0000-0000-000000000000']);
        if (busy) throw new ConflictException({ code: 'TABLE_IN_USE', message: 'table already has an open order', id: busy.id });
      }
      if (tabNumber !== null && tabNumber !== undefined) {
        if (!location.show_tabs) throw new BadRequestException('tabs are not enabled for this location');
        if (!Number.isInteger(tabNumber) || tabNumber < 1 || tabNumber > location.number_of_tabs) throw new BadRequestException('tabNumber must be between 1 and ' + location.number_of_tabs);
        const [busy] = await q.query(`SELECT id FROM transactions WHERE location_id = $1 AND tab_number = $2 AND status IN ('open','held','ordered') AND id <> $3`, [
          location.id,
          tabNumber,
          txn?.id ?? '00000000-0000-0000-0000-000000000000',
        ]);
        if (busy) throw new ConflictException({ code: 'TAB_IN_USE', message: 'tab ' + tabNumber + ' is already open', id: busy.id });
      }
      let tabSpendLimit: number | null = txn?.tab_spend_limit ?? (tabNumber ? (location.tab_spend_limit ?? null) : null);
      if (input.tabSpendLimit !== undefined && input.tabSpendLimit !== tabSpendLimit) {
        assertPermission(ctx, 'canChangeTabSpendAmount', 'change the tab spend limit');
        if (input.tabSpendLimit !== null && (!Number.isInteger(input.tabSpendLimit) || input.tabSpendLimit < 0)) throw new BadRequestException('tabSpendLimit must be a non-negative integer');
        tabSpendLimit = input.tabSpendLimit;
      }

      // Price every line
      const existingById = new Map(existingItems.filter((i) => !i.parent_item_id).map((i) => [i.id as string, i]));
      const taxCache = new Map<string, TaxRateSnapshot[]>();
      const productIds = [...new Set(input.lines.map((l) => l.productId).filter((x): x is string => isUuid(x)))];
      const products = new Map(
        (productIds.length ? await q.query('SELECT * FROM products WHERE id = ANY($1) AND business_id = $2', [productIds, ctx.businessId]) : []).map((p) => [p.id as string, p]),
      );
      const unavailable = new Set(
        (productIds.length ? await q.query('SELECT product_id FROM product_unavailable WHERE product_id = ANY($1) AND location_id = $2', [productIds, location.id]) : []).map((r) => r.product_id as string),
      );
      const catIds = [...new Set([...products.values()].map((p) => p.category_id).filter(isUuid))];
      const courseByCategory = new Map<string, string | null>(
        (catIds.length ? await q.query('SELECT id, course_id FROM categories WHERE id = ANY($1)', [catIds]) : []).map((c) => [c.id as string, c.course_id as string | null]),
      );
      const groupLinks = productIds.length ? await q.query('SELECT product_id, group_id FROM product_mc_groups WHERE product_id = ANY($1)', [productIds]) : [];
      areaModifiers(groupLinks,await siteRules(q,ctx.businessId,device.location_id),productIds)
      const groupIds = [...new Set(groupLinks.map((g) => g.group_id as string))];
      const groups = new Map((groupIds.length ? await q.query('SELECT * FROM multiple_choice_groups WHERE id = ANY($1)', [groupIds]) : []).map((g) => [g.id as string, g]));
      const optionProductIds = [...groups.values()].flatMap((g) => (g.options as Row[]).map((o) => o.productId)).filter(isUuid);
      const optionProducts = new Map(
        (optionProductIds.length ? await q.query('SELECT * FROM products WHERE id = ANY($1) AND business_id = $2', [optionProductIds, ctx.businessId]) : []).map((p) => [p.id as string, p]),
      );

      const originalIds = input.lines.map((l) => l.originalItemId).filter(isUuid);
      const originals = new Map(
        (originalIds.length
          ? await q.query(
              `SELECT ti.*, t.status AS txn_status,
                      (SELECT coalesce(sum(k.net_amount), 0) FROM transaction_items k WHERE k.parent_item_id = ti.id AND k.status = 'active') AS options_net
                 FROM transaction_items ti JOIN transactions t ON t.id = ti.transaction_id
                WHERE ti.id = ANY($1) AND ti.business_id = $2 AND ti.parent_item_id IS NULL`,
              [originalIds, ctx.businessId],
            )
          : []
        ).map((r) => [r.id as string, r]),
      );
      const alreadyRefunded = await this.refundedQuantities(q, originalIds);
      const refundReasonIds = [...new Set(input.lines.map((l) => l.refundReasonId).filter(isUuid))];
      const refundReasons = new Map(
        (refundReasonIds.length ? await q.query('SELECT * FROM refund_reasons WHERE id = ANY($1) AND business_id = $2 AND NOT is_deleted', [refundReasonIds, ctx.businessId]) : []).map((r) => [
          r.id as string,
          r,
        ]),
      );

      // Price bands (F025) and promotions (F021-F023) evaluated in the business time zone.
      const rules = await loadPricingRules(q, ctx.businessId,device.location_id);
      const nowLocal = localTime(new Date(), biz.timezone);
      const bands = activePriceBands(rules.priceBands, { now: nowLocal, locationId: location.id, deviceId: device.id, deviceGroup:device.device_group });

      const priced: PricedLine[] = [];
      const seenExisting = new Set<string>();
      for (const [idx, l] of input.lines.entries()) {
        const label = 'lines[' + idx + ']';
        if (typeof l.quantity !== 'number' || !Number.isFinite(l.quantity) || l.quantity === 0) throw new BadRequestException(label + '.quantity must be a non-zero number');
        this.assertDiscount(l.discount, label + '.discount');
        if (l.id) {
          const ex = existingById.get(l.id);
          if (!ex) throw new BadRequestException(label + '.id does not belong to this transaction');
          if(seenExisting.has(l.id) || Math.sign(Number(ex.quantity))!==Math.sign(l.quantity)) throw new BadRequestException('invalid saved line');
          seenExisting.add(l.id);
          if (ex.status === 'voided') continue;
          if (ex.ordered_at && Number(ex.quantity) !== l.quantity) throw new ConflictException(label + ': ordered lines cannot change quantity; void the line instead');
          const discount = l.discount === undefined ? ex.discount : l.discount;
          const kids = existingItems.filter((i) => i.parent_item_id === ex.id && i.status === 'active');
          priced.push({
            input: { ...l, discount, refundReasonId: ex.refund_reason_id, originalItemId: ex.original_item_id },
            existing: ex,
            name: ex.name,
            quantity: l.quantity,
            unitPrice: ex.unit_price,
            priceIncTax: ex.price_inc_tax,
            taxGroupId: ex.tax_group_id,
            taxRates: ex.tax_rates as TaxRateSnapshot[],
            costPrice: ex.cost_price,
            categoryId: ex.category_id,
            exemptable: ex.tax_exemptable,
            isMisc: ex.is_misc,
            courseId: ex.course_id,
            children: kids.map((k) => ({
              existingId: k.id,
              name: k.name,
              unitPrice: k.unit_price,
              productId: k.product_id,
              groupId: k.mc_group_id,
              optionId: k.mc_option_id,
              taxRates: k.tax_rates as TaxRateSnapshot[],
              taxGroupId: k.tax_group_id,
              priceIncTax: k.price_inc_tax,
            })),
          });
          continue;
        }
        // New line
        if (l.quantity < 0) {
          // Refund line (BL006 / BL007)
          assertPermission(ctx, 'canRefundItems', 'refund items');
          if (!l.refundReasonId || !refundReasons.has(l.refundReasonId)) throw new BadRequestException(label + ': a valid refund reason is required for refunds');
          if (l.discount) throw new BadRequestException(label + ': refund lines cannot be discounted');
        }
        if (l.originalItemId) {
          const orig = originals.get(l.originalItemId);
          if (!orig || orig.txn_status !== 'completed' || orig.status !== 'active' || Number(orig.quantity) <= 0)
            throw new BadRequestException(label + '.originalItemId is not a refundable sale line');
          if (l.quantity >= 0) throw new BadRequestException(label + ': refunds of an original line need a negative quantity');
          const refundable = Number(orig.quantity) - (alreadyRefunded.get(orig.id) ?? 0);
          if (-l.quantity > refundable + 1e-9) throw new ConflictException(label + ': only ' + refundable + ' left to refund on that line');
          alreadyRefunded.set(orig.id, (alreadyRefunded.get(orig.id) ?? 0) - l.quantity);
          // Refund value per unit includes paid modifier options and any discounts given on the original sale.
          const unitNet = Math.round((orig.net_amount + Number(orig.options_net)) / Number(orig.quantity));
          priced.push({
            input: l,
            productId: orig.product_id,
            containerFee:orig.container_fee,
            name: orig.name,
            quantity: l.quantity,
            unitPrice: unitNet,
            priceIncTax: orig.price_inc_tax,
            taxGroupId: orig.tax_group_id,
            taxRates: orig.tax_rates as TaxRateSnapshot[],
            costPrice: orig.cost_price,
            categoryId: orig.category_id,
            exemptable: orig.tax_exemptable,
            children: [],
          });
          continue;
        }
        if (l.misc) {
          // Misc product (F006): custom name and price, business default tax group unless given.
          assertPermission(ctx, 'canAccessMiscProducts', 'sell misc products');
          const name = String(l.misc.name ?? '').trim();
          if (!name || name.length > 80) throw new BadRequestException(label + '.misc.name (1-80 chars) is required');
          if (!Number.isInteger(l.misc.unitPrice) || l.misc.unitPrice < 0) throw new BadRequestException(label + '.misc.unitPrice must be a non-negative integer');
          if (l.quantity < 0) throw new BadRequestException(label + ': misc products cannot be refunded this way');
          const taxGroupId = isUuid(l.misc.taxGroupId) ? l.misc.taxGroupId : await defaultTaxGroup(q, ctx.businessId);
          priced.push({
            input: l,
            name,
            quantity: l.quantity,
            unitPrice: l.misc.unitPrice,
            priceIncTax: biz.is_sale_price_inc_tax,
            taxGroupId,
            taxRates: await this.taxSnapshot(q, ctx.businessId, taxGroupId, taxCache),
            costPrice: 0,
            categoryId: null,
            isMisc: true,
            children: [],
          });
          continue;
        }
        const p = l.productId ? products.get(l.productId) : undefined;
        if (!p) throw new BadRequestException(label + '.productId is not a known product');
        if (p.is_archived || !p.sell_on_till) throw new BadRequestException(label + ': ' + p.name + ' is not available on the till');
        if (unavailable.has(p.id)) throw new ConflictException({ code: 'PRODUCT_86', message: p.name + ' is unavailable (86) at this location' });
        if (p.product_type === 'standard' && !Number.isInteger(l.quantity)) throw new BadRequestException(label + ': quantity must be a whole number for standard products');
        const eatOut = priceMode === 'eat_out' && p.eat_out_price !== null;
        let unitPrice = eatOut ? p.eat_out_price : p.sale_price;
        const band = p.is_variable_price ? null : bandPrice(bands, p.id, unitPrice, priceMode === 'eat_out');
        if (band) unitPrice = band.price;
        if (p.is_variable_price) {
          // BL037: variable price products prompt for a price.
          if (!Number.isInteger(l.unitPrice) || (l.unitPrice as number) < 0) throw new BadRequestException(label + ': ' + p.name + ' has a variable price; unitPrice is required');
          unitPrice = l.unitPrice;
        } else if (l.unitPrice !== undefined && l.unitPrice !== unitPrice) {
          throw new BadRequestException(label + ': price overrides are applied as discounts (set_price)');
        }
        const taxGroupId = (eatOut ? (p.eat_out_tax_group_id ?? p.sale_tax_group_id) : p.sale_tax_group_id) ?? null;
        const pricedLine: PricedLine = {
          input: l,
          product: p,
          name: p.name,
          quantity: l.quantity,
          unitPrice,
          priceIncTax: eatOut ? p.is_eat_out_price_inc_tax : p.is_sale_price_inc_tax,
          taxGroupId,
          taxRates: await this.taxSnapshot(q, ctx.businessId, taxGroupId, taxCache),
          costPrice: p.cost_price,
          categoryId: p.category_id,
          exemptable: p.is_tax_exemptable,
          courseId: courseByCategory.get(p.category_id) ?? null,
          priceBandId: band?.bandId ?? null,
          children: [],
        };
        // Modifiers (F075, BL040): min/max per group assigned to the product.
        const productGroups = groupLinks.filter((g) => g.product_id === p.id).map((g) => groups.get(g.group_id)!);
        const chosen = l.options ?? [];
        if (!Array.isArray(chosen)) throw new BadRequestException(label + '.options must be an array');
        for (const g of productGroups) {
          const picks = chosen.filter((o) => o.groupId === g.id);
          if (picks.length < g.min_selection || picks.length > g.max_selection)
            throw new BadRequestException(label + ': choose between ' + g.min_selection + ' and ' + g.max_selection + ' options for ' + g.name);
        }
        for (const o of chosen) {
          const g = groups.get(o.groupId);
          if (!g || !productGroups.includes(g)) throw new BadRequestException(label + ': option group ' + o.groupId + ' is not assigned to ' + p.name);
          const opt = (g.options as Row[]).find((x) => x.id === o.optionId);
          if (!opt) throw new BadRequestException(label + ': unknown option ' + o.optionId);
          const op = opt.productId ? optionProducts.get(opt.productId) : undefined;
          const optTaxGroup = op ? (op.sale_tax_group_id ?? taxGroupId) : taxGroupId;
          pricedLine.children.push({
            name: opt.name,
            unitPrice: eatOut && Number.isInteger(opt.eatOutPrice) ? opt.eatOutPrice : (opt.salePrice ?? 0),
            productId: op?.id ?? null,
            groupId: g.id,
            optionId: opt.id,
            taxGroupId: optTaxGroup,
            taxRates: await this.taxSnapshot(q, ctx.businessId, optTaxGroup, taxCache),
            priceIncTax: pricedLine.priceIncTax,
          });
        }
        priced.push(pricedLine);
      }

      // Lines removed from the basket: Delete (unordered) vs must Void (ordered) - BL004.
      for (const ex of existingById.values()) {
        if (seenExisting.has(ex.id) || ex.status === 'voided') continue;
        if (ex.ordered_at) throw new ConflictException('line "' + ex.name + '" has been ordered; void it instead of deleting');
        assertPermission(ctx, 'canDeleteUnorderedItems', 'delete lines');
        await q.query('DELETE FROM transaction_items WHERE id = $1', [ex.id]);
        await this.audit.log(ctx, { action: 'line.delete', entity: 'transaction', entityId: txn!.id, before: toApi(ex) }, q);
      }

      // Discount permissions and role limits (BL013, BL014) - only when changed.
      const taxExempt = input.taxExempt === undefined ? !!txn?.tax_exempt : !!input.taxExempt;
      if (taxExempt !== !!txn?.tax_exempt) await this.audit.log(ctx, { action: 'transaction.tax_exempt', entity: 'transaction', entityId: txn?.id ?? null, after: { taxExempt } }, q);
      // Promotions re-evaluate the whole basket on every save (sale lines with whole positive quantities only).
      const [cust] = customerId ? await q.query('SELECT customer_type_id FROM customers WHERE id = $1', [customerId]) : [];
      const promo = applyPromotions(
        priced
          .map((pl, i) => ({ pl, i }))
          .filter(({ pl }) => !pl.isMisc && !pl.input.originalItemId && pl.quantity > 0 && (pl.product?.id ?? pl.existing?.product_id))
          .map(({ pl, i }) => ({
            key: 'L' + i,
            productId: (pl.product?.id ?? pl.existing?.product_id) as string,
            categoryId: pl.categoryId,
            quantity: pl.quantity,
            unitPrice: pl.unitPrice + pl.children.reduce((s, c) => s + c.unitPrice, 0),
          })),
        rules.promotions,
        { now: nowLocal, eatOut: priceMode === 'eat_out', customerTypeId: cust?.customer_type_id ?? null, locationId: location.id },
      );
      const promoParts = new Map<string, number>();
      for (const [i, pl] of priced.entries()) {
        const d = promo.discounts['L' + i] ?? 0;
        if (!d) continue;
        const weights = [pl.unitPrice, ...pl.children.map((c) => c.unitPrice)].map((u) => Math.max(0, u * pl.quantity));
        const total = weights.reduce((a, b) => a + b, 0);
        let left = d;
        weights.forEach((w, k) => {
          const part = k === weights.length - 1 ? left : Math.min(left, Math.floor((d * w) / (total || 1)));
          left -= part;
          promoParts.set(k === 0 ? 'L' + i : 'L' + i + 'C' + (k - 1), part);
        });
      }
      const calcLines: CalcLine[] = [];
      for (const [i, pl] of priced.entries()) {
        const exempt = taxExempt && !!pl.exemptable;
        calcLines.push({ key: 'L' + i, quantity: pl.quantity, unitPrice: pl.unitPrice, priceIncTax: pl.priceIncTax, taxRates: exempt ? [] : pl.taxRates, discount: pl.input.discount, nonDiscountable: pl.quantity < 0, promoDiscount: promoParts.get('L' + i) ?? 0 });
        for (const [j, c] of pl.children.entries()) {
          calcLines.push({ key: 'L' + i + 'C' + j, quantity: pl.quantity, unitPrice: c.unitPrice, priceIncTax: c.priceIncTax, taxRates: exempt ? [] : c.taxRates, nonDiscountable: pl.quantity < 0, promoDiscount: promoParts.get('L' + i + 'C' + j) ?? 0 });
        }
      }
      const calc = calculateBasket(calcLines, input.basketDiscount === undefined ? txn?.basket_discount : input.basketDiscount,biz.post_tax_discounts);
      const byKey = new Map(calc.lines.map((r) => [r.key, r]));
      for (const [i, pl] of priced.entries()) {
        const changed = !pl.existing || !sameJson(pl.existing.discount, pl.input.discount);
        if (!changed || !pl.input.discount) continue;
        const r = byKey.get('L' + i)!;
        assertPermission(ctx, 'canApplyItemDiscounts', 'apply item discounts');
        const lim = ctx.permissions;
        if (!ctx.isOwner && lim.maxItemDiscountAmount != null && r.discountAmount > lim.maxItemDiscountAmount) throw new ForbiddenException('item discount exceeds your role limit');
        if (!ctx.isOwner && lim.maxItemDiscountPercentage != null && discountPercent(r.gross, r.discountAmount) > lim.maxItemDiscountPercentage + 1e-9)
          throw new ForbiddenException('item discount exceeds your role limit of ' + lim.maxItemDiscountPercentage + '%');
        await this.assertDiscountReason(q, ctx, pl.input.discount.reasonId);
      }
      const basketDiscount = input.basketDiscount === undefined ? (txn?.basket_discount ?? null) : input.basketDiscount;
      if (basketDiscount && !sameJson(basketDiscount, txn?.basket_discount)) {
        assertPermission(ctx, 'canApplyBasketDiscounts', 'apply basket discounts');
        const portion = calc.lines.reduce((s, r) => s + r.basketDiscountPortion, 0);
        const base = calc.lines.reduce((s, r) => s + Math.max(0, r.gross - r.discountAmount), 0);
        const lim = ctx.permissions;
        if (!ctx.isOwner && lim.maxBasketDiscountAmount != null && portion > lim.maxBasketDiscountAmount) throw new ForbiddenException('basket discount exceeds your role limit');
        if (!ctx.isOwner && lim.maxBasketDiscountPercentage != null && discountPercent(base, portion) > lim.maxBasketDiscountPercentage + 1e-9)
          throw new ForbiddenException('basket discount exceeds your role limit of ' + lim.maxBasketDiscountPercentage + '%');
        await this.assertDiscountReason(q, ctx, basketDiscount.reasonId);
      }
      const scDisabled = input.serviceChargeDisabled === undefined ? !!txn?.service_charge_disabled : !!input.serviceChargeDisabled;
      if (scDisabled && !txn?.service_charge_disabled) assertPermission(ctx, 'canDisableServiceCharge', 'remove the service charge');
      const covers = input.covers === undefined ? (txn?.covers ?? null) : input.covers;
      const serviceCharge = serviceChargeFor(biz, { dining, covers, disabled: scDisabled }, calc.total);
      const feeFor=(l:PricedLine):number=>l.existing?.container_fee??l.product?.container_fee??l.containerFee??0;
      const containerFees=priced.reduce((n,l)=>n+roundMoney(feeFor(l)*l.quantity),0);
      if (tabSpendLimit !== null && tabNumber && calc.total + serviceCharge+containerFees > tabSpendLimit) throw new ConflictException({ code: 'TAB_LIMIT', message: 'tab spend limit exceeded' });

      const added = priced.filter(l=>!l.existing && l.quantity>0).flatMap(l=>[l.input.productId,...l.children.map(o=>o.productId)]).filter(isUuid);
      if(biz.age_checks_enabled && added.length){
        const [restriction] = await q.query('SELECT max(greatest(p.age_restriction,c.age_restriction)) AS age FROM products p LEFT JOIN categories c ON c.id=p.category_id WHERE p.id=ANY($1) AND p.business_id=$2',[added,ctx.businessId]);
        if(restriction.age>0){
          const [check] = await q.query(`SELECT action,after FROM audit_logs WHERE business_id=$1 AND device_id=$2 AND staff_id=$3
            AND action IN ('age.verified','age.declined') AND after->>'saleRef'=$4 AND created_at>now()-interval '30 minutes'
            ORDER BY created_at DESC LIMIT 1`,[ctx.businessId,device.id,ctx.staffId,id ?? input.clientRef ?? null]);
          if(check?.action!=='age.verified'|| !(check.after.required>=restriction.age) || (check.after.customerId??null)!==(customerId??null)) throw new ConflictException({code:'AGE_CHECK',message:'Verify customer age before selling restricted products'});
        }
      }
      // Write transaction
      const incTax = biz.is_sale_price_inc_tax;
      if (!txn) {
        const [{ n }] = await q.query('SELECT coalesce(max(txn_number), 0) + 1 AS n FROM transactions WHERE device_id = $1', [device.id]);
        [txn] = await q.query(
          `INSERT INTO transactions (business_id, location_id, device_id, staff_id, user_id, end_of_day_id, txn_number, barcode, client_ref, status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'open') RETURNING *`,
          [ctx.businessId, location.id, device.id, ctx.staffId ?? null, ctx.userId ?? null, eod.id, n, 'RECB' + String(randomInt(1e9, 1e10 - 1)) + String(n % 100).padStart(2, '0'), input.clientRef ?? null],
        );
      }
      const t = txn!;
      await q.query(
        `UPDATE transactions SET customer_id = $2, dining_option = $3, price_mode = $4, table_id = $5, tab_number = $6, tab_name = $7, tab_spend_limit = $8, covers = $9,
           is_inc_tax = $10, basket_discount = $11::text::jsonb, subtotal = $12, discount_total = $13, tax_total = $14, total = $15, taxes = $16::text::jsonb,
           notes = $17, tax_exempt = $18, service_charge = $19, service_charge_disabled = $20, promotions = $21::text::jsonb, container_fees=$22, updated_at = now() WHERE id = $1`,
        [
          t.id,
          customerId,
          dining,
          priceMode,
          tableId,
          tabNumber,
          input.tabName === undefined ? t.tab_name : input.tabName,
          tabSpendLimit,
          input.covers === undefined ? t.covers : input.covers,
          incTax,
          basketDiscount ? JSON.stringify(basketDiscount) : null,
          calc.subtotal,
          calc.discountTotal,
          calc.taxTotal,
          calc.total + serviceCharge+containerFees,
          JSON.stringify(calc.taxes),
          input.notes === undefined ? t.notes : input.notes,
          taxExempt,
          serviceCharge,
          scDisabled,
          JSON.stringify(promo.applied),containerFees,
        ],
      );
      for (const [i, pl] of priced.entries()) {
        const r = byKey.get('L' + i)!;
        const common = [
          pl.quantity,
          r.discountAmount,
          r.basketDiscountPortion,
          r.net,
          r.tax,
          r.total,
          pl.input.discount ? JSON.stringify(pl.input.discount) : null,
          i * 10,
          pl.input.notes === undefined ? (pl.existing?.notes ?? null) : pl.input.notes,
        ];
        let itemId: string;
        if (pl.existing) {
          itemId = pl.existing.id;
          await q.query(
            `UPDATE transaction_items SET quantity = $2, discount_amount = $3, basket_discount_portion = $4, net_amount = $5, tax_amount = $6, line_total = $7,
               discount = $8::text::jsonb, sort = $9, notes = $10, promotion_discount = $11, promotion_id = $12 WHERE id = $1`,
            [itemId, ...common, r.promoDiscount, promo.lineDiscountPromotion['L' + i] ?? null],
          );
          for (const [j, c] of pl.children.entries()) {
            const cr = byKey.get('L' + i + 'C' + j)!;
            await q.query('UPDATE transaction_items SET quantity = $2, net_amount = $3, tax_amount = $4, line_total = $5, promotion_discount = $6 WHERE id = $1', [
              c.existingId,
              pl.quantity,
              cr.net,
              cr.tax,
              cr.total,
              cr.promoDiscount,
            ]);
          }
          if (!sameJson(pl.existing.discount, pl.input.discount))
            await this.audit.log(ctx, { action: 'line.discount', entity: 'transaction', entityId: t.id, before: pl.existing.discount, after: pl.input.discount }, q);
        } else {
          const [row] = await q.query(
            `INSERT INTO transaction_items (business_id, transaction_id, product_id, category_id, name, unit_price, cost_price, tax_group_id, tax_rates, refund_reason_id, original_item_id,
               quantity, discount_amount, basket_discount_portion, net_amount, tax_amount, line_total, discount, sort, notes, price_inc_tax, is_misc, tax_exemptable, course_id,
               promotion_discount, promotion_id, price_band_id,container_fee)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::text::jsonb,$10,$11,$12,$13,$14,$15,$16,$17,$18::text::jsonb,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28) RETURNING id`,
            [
              ctx.businessId,
              t.id,
              pl.product?.id ?? pl.productId ?? null,
              pl.categoryId,
              pl.name,
              pl.unitPrice,
              pl.costPrice,
              pl.taxGroupId,
              JSON.stringify(pl.taxRates),
              pl.input.refundReasonId ?? null,
              pl.input.originalItemId ?? null,
              ...common,
              pl.priceIncTax,
              !!pl.isMisc,
              !!pl.exemptable,
              pl.courseId ?? null,
              r.promoDiscount,
              promo.lineDiscountPromotion['L' + i] ?? null,
              pl.priceBandId ?? null,feeFor(pl),
            ],
          );
          itemId = row.id;
          if (pl.input.discount) await this.audit.log(ctx, { action: 'line.discount', entity: 'transaction', entityId: t.id, after: { line: pl.name, ...pl.input.discount } }, q);
          if (pl.quantity < 0) await this.audit.log(ctx, { action: 'line.refund', entity: 'transaction', entityId: t.id, reason: pl.input.refundReasonId, after: { line: pl.name, quantity: pl.quantity } }, q);
          for (const [j, c] of pl.children.entries()) {
            const cr = byKey.get('L' + i + 'C' + j)!;
            await q.query(
              `INSERT INTO transaction_items (business_id, transaction_id, parent_item_id, product_id, category_id, mc_group_id, mc_option_id, name, unit_price, price_inc_tax, tax_group_id, tax_rates,
                 quantity, net_amount, tax_amount, line_total, sort, ordered_at, tax_exemptable, course_id, promotion_discount)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::text::jsonb,$13,$14,$15,$16,$17,NULL,$18,$19,$20)`,
              [
                ctx.businessId,
                t.id,
                itemId,
                c.productId,
                pl.categoryId,
                c.groupId,
                c.optionId,
                c.name,
                c.unitPrice,
                c.priceIncTax,
                c.taxGroupId,
                JSON.stringify(c.taxRates),
                pl.quantity,
                cr.net,
                cr.tax,
                cr.total,
                i * 10 + j + 1,
                !!pl.exemptable,
                pl.courseId ?? null,
                cr.promoDiscount,
              ],
            );
          }
        }
      }
      if (basketDiscount && !sameJson(basketDiscount, t.basket_discount))
        await this.audit.log(ctx, { action: 'basket.discount', entity: 'transaction', entityId: t.id, after: basketDiscount }, q);

      await q.query('UPDATE transaction_items i SET benefit=p.benefit,minutes=p.bundle_minutes,gift_card=p.gift_card FROM products p WHERE p.id=i.product_id AND i.transaction_id=$1 AND p.business_id=$2',[t.id,ctx.businessId])
      await q.query('UPDATE transaction_items i SET minutes=o.minutes,gift_card=o.gift_card FROM transaction_items o WHERE i.original_item_id=o.id AND i.transaction_id=$1',[t.id])
      const [invalid]=await q.query("SELECT 1 FROM transaction_items WHERE transaction_id=$1 AND status='active' AND ((minutes>0 AND $2::uuid IS NULL) OR (gift_card AND (abs(quantity)<>1 OR line_total=0 OR minutes>0 OR benefit IS NOT NULL)))",[t.id,customerId])
      if(invalid)throw new BadRequestException('Select a customer for minutes. Gift cards need one unit and a positive sale value without benefits or minutes.')
      let tickets: Row[] = [];
      if (action === 'order') tickets = await this.order(ctx, q, t.id, device);
      if (action === 'hold') {
        assertPermission(ctx, 'canHoldTransaction', 'hold transactions');
        await q.query(`UPDATE transactions SET status = CASE WHEN status = 'ordered' THEN 'ordered' ELSE 'held' END WHERE id = $1`, [t.id]);
      }
      // Saving a table/tab order without ordering still parks it (held) so it shows on the tabs screen.
      if (action === 'save' && (tableId || tabNumber) && t.status === 'open') await q.query(`UPDATE transactions SET status = 'held' WHERE id = $1 AND status = 'open'`, [t.id]);
      return { id: t.id, tickets };
    });
    const txn = await this.get(ctx, result.id);
    return { ...txn, tickets: result.tickets };
  }

  private async assertDiscountReason(q: Queryable, ctx: AuthContext, reasonId: string | null | undefined) {
    if (!reasonId) return;
    const [r] = await q.query('SELECT id FROM discount_reasons WHERE id = $1 AND business_id = $2 AND NOT is_deleted', [reasonId, ctx.businessId]);
    if (!r) throw new BadRequestException('discount reason not found');
  }

  /** Marks unordered lines as ordered and creates kitchen tickets per order channel (BL058, BL067). */
  private async order(ctx: AuthContext, q: Queryable, txnId: string, device: Row): Promise<Row[]> {
    const items = await q.query(
      `SELECT ti.*, c.order_channel_ids FROM transaction_items ti LEFT JOIN categories c ON c.id = ti.category_id
        WHERE ti.transaction_id = $1 AND ti.ordered_at IS NULL AND ti.status = 'active' ORDER BY ti.sort`,
      [txnId],
    );
    if (!items.length) return [];
    await q.query('UPDATE transaction_items SET ordered_at = now() WHERE transaction_id = $1 AND ordered_at IS NULL', [txnId]);
    const [t] = await q.query('SELECT * FROM transactions WHERE id = $1', [txnId]);
    let ticketNumber = t.ticket_number;
    if (!ticketNumber) {
      ticketNumber = device.ticket_prefix + String(device.next_ticket_number).padStart(String(device.ticket_limit).length, '0');
      const next = device.next_ticket_number >= device.ticket_limit ? 1 : device.next_ticket_number + 1; // BL066 reset at 999
      await q.query('UPDATE devices SET next_ticket_number = $1 WHERE id = $2', [next, device.id]);
      device.next_ticket_number = next;
    }
    await q.query(`UPDATE transactions SET status = 'ordered', ticket_number = $2, updated_at = now() WHERE id = $1`, [txnId, ticketNumber]);
    return this.createTickets(ctx, q, t, ticketNumber, items.filter((i) => !i.parent_item_id), items.filter((i) => i.parent_item_id), 'new');
  }

  private async createTickets(ctx: AuthContext, q: Queryable, t: Row, ticketNumber: string, parents: Row[], children: Row[], kind: 'new' | 'void' | 'fire', extra: Row = {}): Promise<Row[]> {
    const channels = await q.query('SELECT id, name FROM order_channels WHERE business_id = $1', [ctx.businessId]);
    const channelName = new Map(channels.map((c) => [c.id as string, c.name as string]));
    const [table] = t.table_id ? await q.query('SELECT name FROM seating_tables WHERE id = $1', [t.table_id]) : [];
    const byChannel = new Map<string, Row[]>();
    for (const it of parents) {
      const chans: string[] = it.order_channel_ids ?? [];
      for (const ch of chans) byChannel.set(ch, [...(byChannel.get(ch) ?? []), it]);
    }
    const tickets: Row[] = [];
    for (const [channelId, its] of byChannel) {
      const payload = {
        orderId: t.id,
        orderNumber: ticketNumber,
        type: kind === 'fire' ? 'change' : kind,
        ...extra,
        serviceType: t.dining_option === 'eat_in' ? 'dine-in' : t.dining_option === 'take_away' ? 'takeaway' : 'delivery',
        table: table?.name ?? (t.tab_number ? 'Tab ' + t.tab_number : undefined),
        staff: ctx.staffName,
        covers: t.covers ?? undefined,
        createdAt: new Date().toISOString(),
        station: channelName.get(channelId),
        items: its.map((i) => ({
          name: i.name,
          quantity: Number(i.quantity),
          modifiers: children.filter((c) => c.parent_item_id === i.id).map((c) => c.name),
          note: i.notes ?? undefined,
          voided: kind === 'void' || undefined,
        })),
      };
      const [row] = await q.query(
        `INSERT INTO kitchen_tickets (business_id, transaction_id, location_id, channel_id, channel_name, kind, ticket_number, payload) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::text::jsonb) RETURNING *`,
        [ctx.businessId, t.id, t.location_id, channelId, channelName.get(channelId) ?? null, kind, ticketNumber, JSON.stringify(payload)],
      );
      tickets.push(toApi(row));
    }
    return tickets;
  }

  /** Void an ordered line (F007, BL004, BL005). */
  async voidLine(ctx: AuthContext, id: string, body: { itemId: string; reason?: string; reasonId?: string }) {
    const result = await this.db.tx(async (q) => {
      const [t] = await q.query('SELECT * FROM transactions WHERE id = $1 AND business_id = $2 FOR UPDATE', [id, ctx.businessId]);
      if (!t) throw new NotFoundException('transaction not found');
      if (!['open', 'held', 'ordered'].includes(t.status)) throw new ConflictException('transaction is ' + t.status);
      if (t.paid !== 0) throw new ConflictException('transaction is partially paid');
      const [item] = await q.query('SELECT * FROM transaction_items WHERE id = $1 AND transaction_id = $2 AND parent_item_id IS NULL', [body?.itemId, id]);
      if (!item) throw new NotFoundException('line not found');
      if (item.status === 'voided') throw new ConflictException('line is already voided');
      if (!item.ordered_at) {
        throw new ConflictException('line has not been ordered; delete it instead');
      }
      assertPermission(ctx, 'canVoidItems', 'void ordered lines');
      let reason = body?.reason ?? null;
      if (body?.reasonId) {
        const [r] = await q.query(`SELECT name FROM cash_reasons WHERE id = $1 AND business_id = $2 AND kind = 'void'`, [body.reasonId, ctx.businessId]);
        if (!r) throw new BadRequestException('void reason not found');
        reason = r.name;
      }
      await q.query(`UPDATE transaction_items SET status = 'voided', voided_at = now(), voided_by_staff_id = $2, void_reason = $3 WHERE id = $1 OR parent_item_id = $1`, [
        item.id,
        ctx.staffId ?? null,
        reason,
      ]);
      await this.recalculate(q, t);
      await this.audit.log(ctx, { action: 'line.void', entity: 'transaction', entityId: id, reason, before: toApi(item) }, q);
      const [device] = ctx.deviceId ? await q.query('SELECT * FROM devices WHERE id = $1', [ctx.deviceId]) : [];
      let tickets: Row[] = [];
      if (device?.print_order_tickets !== false) {
        const [cat] = item.category_id ? await q.query('SELECT order_channel_ids FROM categories WHERE id = $1', [item.category_id]) : [];
        const kids = await q.query('SELECT * FROM transaction_items WHERE parent_item_id = $1', [item.id]);
        tickets = await this.createTickets(ctx, q, t, t.ticket_number ?? '', [{ ...item, order_channel_ids: cat?.order_channel_ids ?? [] }], kids, 'void');
      }
      return tickets;
    });
    return { ...(await this.get(ctx, id)), tickets: result };
  }

  /** Recomputes totals from stored line snapshots (after a void). */
  private async recalculate(q: Queryable, t: Row) {
    const items = await q.query(`SELECT * FROM transaction_items WHERE transaction_id = $1 AND status = 'active' ORDER BY sort`, [t.id]);
    const containerFees=items.reduce((n,i)=>n+roundMoney(i.container_fee*Number(i.quantity)),0);
    const lines: CalcLine[] = items.map((i) => ({
      key: i.id,
      quantity: Number(i.quantity),
      unitPrice: i.unit_price,
      priceIncTax: i.price_inc_tax,
      taxRates: t.tax_exempt && i.tax_exemptable ? [] : (i.tax_rates as TaxRateSnapshot[]),
      discount: i.discount,
      nonDiscountable: Number(i.quantity) < 0,
      // Stored promotion discounts are kept (promotions are re-evaluated on the next basket save).
      promoDiscount: i.promotion_discount ?? 0,
    }));
    const [biz] = await q.query('SELECT * FROM businesses WHERE id = $1', [t.business_id]);
    const calc = calculateBasket(lines,t.basket_discount,biz.post_tax_discounts);
    const serviceCharge = serviceChargeFor(biz, { dining: t.dining_option, covers: t.covers, disabled: t.service_charge_disabled }, calc.total);
    for (const r of calc.lines) {
      await q.query('UPDATE transaction_items SET discount_amount = $2, basket_discount_portion = $3, net_amount = $4, tax_amount = $5, line_total = $6 WHERE id = $1', [
        r.key,
        r.discountAmount,
        r.basketDiscountPortion,
        r.net,
        r.tax,
        r.total,
      ]);
    }
    await q.query('UPDATE transactions SET subtotal = $2, discount_total = $3, tax_total = $4, total = $5, taxes = $6::text::jsonb, service_charge = $7,container_fees=$8, updated_at = now() WHERE id = $1', [
      t.id,
      calc.subtotal,
      calc.discountTotal,
      calc.taxTotal,
      calc.total + serviceCharge+containerFees,
      JSON.stringify(calc.taxes),
      serviceCharge,containerFees,
    ]);
  }

  /** Clear (cancel) a transaction that has no payments and no ordered lines. */
  async cancel(ctx: AuthContext, id: string) {
    return this.db.tx(async (q) => {
      const [t] = await q.query('SELECT * FROM transactions WHERE id = $1 AND business_id = $2 FOR UPDATE', [id, ctx.businessId]);
      if (!t) throw new NotFoundException('transaction not found');
      if (!['open', 'held'].includes(t.status) && t.status !== 'ordered') throw new ConflictException('transaction is ' + t.status);
      if (t.paid !== 0) throw new ConflictException('transaction has payments');
      const [o] = await q.query(`SELECT count(*)::int AS n FROM transaction_items WHERE transaction_id = $1 AND ordered_at IS NOT NULL AND status = 'active'`, [id]);
      if (o.n > 0) throw new ConflictException('void the ordered lines before clearing');
      assertPermission(ctx, 'canClearTransaction', 'clear transactions');
      await q.query(`UPDATE transactions SET status = 'cancelled', updated_at = now() WHERE id = $1`, [id]);
      await this.audit.log(ctx, { action: 'transaction.clear', entity: 'transaction', entityId: id }, q);
      return { id, status: 'cancelled' };
    });
  }

  // ---------------------------------------------------------------- payment

  /**
   * Adds a tender (F002, F004). The sale completes only when the outstanding balance reaches zero (BL002).
   * Cash may be over-tendered (change is given); other tenders cannot exceed the balance.
   * Each tender attempt can carry an idempotency key so retries never double-charge (BL085).
   */
  async pay(ctx: AuthContext, id: string, body: PayInput,tableLink?:string) {
    const out = await this.db.tx(async (q) => {
      if (body?.idempotencyKey) {
        const [dup] = await q.query('SELECT transaction_id FROM tenders WHERE business_id = $1 AND idempotency_key = $2', [ctx.businessId, body.idempotencyKey]);
        if (dup) {
          if (dup.transaction_id !== id) throw new ConflictException('idempotency key already used for another transaction');
          return { duplicate: true, openDrawer: false, change: 0 };
        }
      }
      const [t] = await q.query('SELECT * FROM transactions WHERE id = $1 AND business_id = $2 FOR UPDATE', [id, ctx.businessId]);
      if (!t) throw new NotFoundException('transaction not found');
      if(tableLink){
        const [valid]=await q.query(`UPDATE payment_links SET simulated_at=now() WHERE id=$1 AND transaction_id=$2 AND table_id=$3 AND amount=$4 AND expires_at>now() AND simulated_at IS NULL AND business_id=$5 RETURNING id`,[tableLink,id,t.table_id,t.total-t.paid,ctx.businessId])
        if(!valid||body.amount!==t.total-t.paid)throw new ConflictException('The bill changed or this link expired')
      }
      if (!['open', 'held', 'ordered'].includes(t.status)) throw new ConflictException('transaction is ' + t.status);
      const device = ctx.deviceId ? (await q.query('SELECT * FROM devices WHERE id = $1', [ctx.deviceId]))[0] : undefined;
      if (device && !device.pay_button_enabled) throw new ForbiddenException('the pay button is disabled on this device'); // BL003
      if (!isUuid(body?.tenderTypeId)) throw new BadRequestException('tenderTypeId is required');
      const [tt] = await q.query('SELECT * FROM tender_types WHERE id = $1 AND business_id = $2 AND is_enabled', [body.tenderTypeId, ctx.businessId]);
      if (!tt) throw new BadRequestException('tender type not found or disabled');
      if (!Number.isInteger(body.amount)) throw new BadRequestException('amount must be an integer in minor units');
      const [{ n: lineCount }] = await q.query(`SELECT count(*)::int AS n FROM transaction_items WHERE transaction_id = $1 AND status = 'active'`, [id]);
      if (lineCount === 0) throw new BadRequestException('transaction has no items');

      // F059 Standalone Payments: card taken on a standalone (4G) card machine, recorded but not processed by the till.
      if (tt.standalone && (tt.classification !== 'card' || tt.is_integrated)) throw new BadRequestException('Standalone Payments must be a non-integrated card tender');
      if (body.provider === 'queued-offline' && (!tt.is_integrated || tt.classification !== 'card')) throw new BadRequestException('Only integrated card payments can be stored offline');
      let shiftId=null;
      if(tt.server_banked){
        assertPermission(ctx,'canServerBank','take server banked payments');
        const [s]=await q.query('SELECT id FROM banking_shifts WHERE staff_id=$1 AND device_id=$2 AND closed_at IS NULL FOR UPDATE',[ctx.staffId,ctx.deviceId]);
        if(!s)throw new ConflictException('Open a banking shift first');
        shiftId=s.id;
      }
      if(tt.benefit){
        const [business]=await q.query('SELECT currency,ebt_authorized FROM businesses WHERE id=$1',[ctx.businessId])
        if(business.currency!=='USD'||!business.ebt_authorized||!tt.is_integrated||tt.classification!=='card'||body.tip||body.amount<=0||t.hold_reference)throw new BadRequestException('EBT requires an authorised US business and integrated card tender without tips')
        const [eligible]=await q.query("SELECT coalesce(sum(line_total),0)-(SELECT coalesce(sum(amount),0) FROM tenders WHERE transaction_id=$1 AND benefit=$2) AS amount FROM transaction_items WHERE transaction_id=$1 AND status='active' AND benefit=$2",[id,tt.benefit])
        if(body.amount>Number(eligible.amount))throw new BadRequestException('Payment exceeds eligible amount')
      }
      if(Number(tt.surcharge_percent)>0&&body.amount>0&&t.total>0){
        if(tt.classification!=='card'||tt.benefit||t.hold_reference||tableLink)throw new BadRequestException('Surcharging unavailable for this payment')
        const fee=Math.round(body.amount*Number(tt.surcharge_percent)/100)
        if(body.surcharge!==fee)throw new ConflictException('Confirm the card fee before payment')
        t.total+=fee
        body.amount+=fee
        await q.query('UPDATE transactions SET surcharge=surcharge+$2,total=total+$2 WHERE id=$1',[id,fee])
      }
      if(body.holdReference){
        if(!tt.is_integrated||t.hold_reference!==body.holdReference||t.hold_captured!=null||body.amount<=0||body.amount>t.hold_amount||t.device_id!==ctx.deviceId)throw new ConflictException('Invalid or captured card hold');
        await q.query('UPDATE transactions SET hold_captured=$1 WHERE id=$2',[body.amount,id]);
      }else if(t.hold_reference && tt.classification==='card')throw new ConflictException('Use the authorised card');
      const tip=body.tip??0;
      if(tip!==0){
        if(!Number.isSafeInteger(tip)||tip<0||tip>10000000||t.total<=0||body.amount<tip||!['cash','card'].includes(tt.classification))throw new BadRequestException('Invalid tip or tender');
        const [biz]=await q.query('SELECT tipping_enabled FROM businesses WHERE id=$1',[ctx.businessId]);
        if(!biz.tipping_enabled)throw new BadRequestException('Tipping disabled');
        t.total+=tip;
        await q.query('UPDATE transactions SET tip=tip+$2,total=total+$2 WHERE id=$1',[id,tip]);
      }
      const step=tt.classification==='cash'?Number(tt.rounding_step):0
      const rounded=(v:number)=>step?Math.sign(v)*Math.round(Math.abs(v)/step)*step:v
      // Apply once, on a single cash settlement. Deposits, gratuity and service charge are excluded.
      if(tt.classification==='cash' && t.paid===0 && t.total>0){
        const [b]=await q.query('SELECT * FROM businesses WHERE id=$1',[ctx.businessId]);
        if(b.currency==='USD'&&b.cash_discount_enabled){
          const base=Math.max(0,t.total-t.container_fees-t.service_charge-tip)
          const discount=Math.min(base,b.cash_discount_fixed||roundMoney(base*Number(b.cash_discount_percent)/100))
          if(discount>0 && body.amount>=rounded(t.total-discount)){
            t.total-=discount;
            await q.query('UPDATE transactions SET cash_discount=$2,discount_total=discount_total+$2,total=total-$2 WHERE id=$1',[id,discount]);
            await this.audit.log(ctx,{action:'cash.discount',entity:'transaction',entityId:id,after:{amount:discount}},q)
          }
        }
      }
      const due=t.total-t.paid
      const adjustment=rounded(due)-due
      if(adjustment&&Math.abs(body.amount)>=Math.abs(rounded(due))){
        t.total+=adjustment
        await q.query('UPDATE transactions SET total=total+$2,cash_adjustment=cash_adjustment+$2 WHERE id=$1',[id,adjustment])
      }
      const balance = t.total - t.paid;
      const refund = t.total < 0 || (balance < 0 && t.paid >= 0);
      let amount = body.amount;
      if (refund) {
        assertPermission(ctx, 'canRefundItems', 'refund');
        const max = ctx.permissions.maxRefundAmount;
        if (!ctx.isOwner && max != null && -t.total > max) throw new ForbiddenException('refund exceeds your role limit');
        if (amount > 0) amount = -amount; // refund tenders are recorded as negative amounts
        if (amount < balance) throw new BadRequestException('refund tender exceeds the amount due back'); // BL008 partial refund ok
        if (tt.is_integrated) {
          // BL011: card reader refunds need the original transaction paid by integrated card.
          const [orig] = await q.query(
            `SELECT 1 FROM transaction_items ti JOIN transaction_items o ON o.id = ti.original_item_id JOIN tenders tn ON tn.transaction_id = o.transaction_id
              JOIN tender_types x ON x.id = tn.tender_type_id WHERE ti.transaction_id = $1 AND x.is_integrated LIMIT 1`,
            [id],
          );
          if (!orig) throw new BadRequestException('integrated card refunds require the original integrated card transaction');
        }
      } else {
        if (amount < 0) throw new BadRequestException('amount must be positive');
        if (amount === 0 && balance !== 0) throw new BadRequestException('amount must be greater than zero');
        if (tt.classification !== 'cash' && amount > balance) throw new BadRequestException('only cash can be over-tendered');
      }
      let change = 0;
      if (!refund && tt.classification === 'cash' && amount > balance) change = amount - balance;
      const applied = amount - change;
      const note:Row=tt.account_kind?await accountTender(q,t,tt.account_kind,applied,body.noteCode):{};
      await q.query(
        `INSERT INTO tenders (business_id, transaction_id, tender_type_id, classification, name, amount, change_given, idempotency_key, provider, provider_ref, last4, staff_id,account_kind,note_code,note_balance,tip,shift_id,benefit,offline_status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
        [
          ctx.businessId,
          id,
          tt.id,
          tt.classification,
          tt.name,
          applied,
          change,
          body.idempotencyKey ?? null,
          tt.standalone ? 'standalone' : body.provider ?? null,
          body.providerRef ? String(body.providerRef).slice(0, 120) : null,
          body.last4 ? String(body.last4).slice(-4) : null,
          ctx.staffId ?? null,tt.account_kind,note.barcode??null,note.balance??null,tip,shiftId,tt.benefit,body.provider === 'queued-offline' ? 'pending' : null,
        ],
      );
      const paid = t.paid + applied;
      const completed = paid === t.total;
      await q.query('UPDATE transactions SET paid = $2, change_given = change_given + $3, updated_at = now() WHERE id = $1', [id, paid, change]);
      if (completed) await this.complete(ctx, q, { ...t, paid }, device);
      return { duplicate: false, openDrawer: tt.classification === 'cash', change };
    });
    const txn = await this.get(ctx, id);
    return { ...txn, completed: txn.status === 'completed', change: out.change, openDrawer: out.openDrawer && txn.status === 'completed', duplicate: out.duplicate };
  }

  private async complete(ctx: AuthContext, q: Queryable, t: Row, device: Row | undefined) {
    await rewards(q,t);
    await earn(q,t);
    if (device?.mandatory_customer && !t.customer_id) throw new BadRequestException('a customer must be selected on this device'); // BL054
    const eod = await this.openEndOfDay(ctx, q);
    if(!eod)throw new ConflictException('Open the till before completing this sale');
    await q.query(`UPDATE transactions SET status = 'completed', completed_at = now(), end_of_day_id = coalesce($2, end_of_day_id) WHERE id = $1`, [t.id, eod?.id ?? null]);
    // Stock: sales reduce stock, refunds return stock only when the reason says so (BL010).
    const items = await q.query(
      `SELECT ti.*, p.track_stock, rr.return_to_stock FROM transaction_items ti JOIN products p ON p.id = ti.product_id
         LEFT JOIN refund_reasons rr ON rr.id = coalesce(ti.refund_reason_id, (SELECT refund_reason_id FROM transaction_items x WHERE x.id = ti.parent_item_id))
        WHERE ti.transaction_id = $1 AND ti.status = 'active'`,
      [t.id],
    );
    for (const it of items) {
      if (!it.track_stock) continue;
      const qty = Number(it.quantity);
      if (qty < 0 && it.return_to_stock === false) continue;
      await applyStockChange(q, {
        businessId: ctx.businessId,
        productId: it.product_id,
        locationId: t.location_id,
        qtyChange: -qty,
        reason: qty < 0 ? 'refund' : 'sale',
        refType: 'transaction',
        refId: t.id,
        staffId: ctx.staffId ?? null,
        userId: ctx.userId ?? null,
      });
    }
    await this.audit.log(ctx,{entity:'transaction',entityId:t.id,action:'transaction.completed'},q);
    // Ordered tickets are no longer pending once the bill is paid.
    await q.query(`UPDATE kitchen_tickets SET status = 'bumped', bumped_at = coalesce(bumped_at, now()) WHERE transaction_id = $1 AND status = 'pending' AND kind = 'void'`, [t.id]);
  }

  // ---------------------------------------------------------------- hospitality (Phase 2)

  /** Service stage for a table/tab (F112). */
  async setStage(ctx: AuthContext, id: string, stageId: string | null) {
    if (stageId !== null && !isUuid(stageId)) throw new BadRequestException('stageId must be a UUID or null');
    if (stageId) {
      const [st] = await this.db.query('SELECT id FROM service_stages WHERE id = $1 AND business_id = $2', [stageId, ctx.businessId]);
      if (!st) throw new BadRequestException('service stage not found');
    }
    const [row] = await this.db.query(
      `UPDATE transactions SET service_stage_id = $3, service_stage_at = CASE WHEN $3::uuid IS NULL THEN NULL ELSE now() END, updated_at = now()
        WHERE id = $1 AND business_id = $2 AND status IN ('open','held','ordered') RETURNING id`,
      [isUuid(id) ? id : null, ctx.businessId, stageId],
    );
    if (!row) throw new NotFoundException('active transaction not found');
    return this.get(ctx, id);
  }

  /** Course firing (F088): sends a "fire" ticket for ordered items of a course that have not been fired yet. */
  async fireCourse(ctx: AuthContext, id: string, courseId: string) {
    if (!isUuid(courseId)) throw new BadRequestException('courseId is required');
    const tickets = await this.db.tx(async (q) => {
      const [t] = await q.query('SELECT * FROM transactions WHERE id = $1 AND business_id = $2 FOR UPDATE', [isUuid(id) ? id : null, ctx.businessId]);
      if (!t) throw new NotFoundException('transaction not found');
      const [course] = await q.query('SELECT * FROM courses WHERE id = $1 AND business_id = $2', [courseId, ctx.businessId]);
      if (!course) throw new BadRequestException('course not found');
      const items = await q.query(
        `SELECT ti.*, c.order_channel_ids FROM transaction_items ti LEFT JOIN categories c ON c.id = ti.category_id
          WHERE ti.transaction_id = $1 AND ti.parent_item_id IS NULL AND ti.status = 'active' AND ti.course_id = $2 AND ti.ordered_at IS NOT NULL AND ti.fired_at IS NULL ORDER BY ti.sort`,
        [t.id, courseId],
      );
      if (!items.length) throw new ConflictException('no ordered items waiting to be fired for ' + course.name);
      await q.query('UPDATE transaction_items SET fired_at = now() WHERE id = ANY($1)', [items.map((i) => i.id)]);
      const kids = await q.query(`SELECT * FROM transaction_items WHERE parent_item_id = ANY($1) AND status = 'active'`, [items.map((i) => i.id)]);
      await this.audit.log(ctx, { action: 'course.fire', entity: 'transaction', entityId: t.id, after: { course: course.name, items: items.length } }, q);
      return this.createTickets(ctx, q, t, t.ticket_number ?? '', items, kids, 'fire', { notes: 'FIRE COURSE: ' + course.name, course: course.name });
    });
    return { ...(await this.get(ctx, id)), tickets };
  }

  /**
   * Move / merge (F111): move a whole table/tab to another table/tab (merging when the target already has an order),
   * or move selected items (optionally part quantities) and covers. Not allowed once payments were taken.
   */
  async move(ctx: AuthContext, id: string, body: { tableId?: string | null; tabNumber?: number | null; items?: Array<{ itemId: string; quantity?: number }>; covers?: number }) {
    const result = await this.db.tx(async (q) => {
      const [src] = await q.query('SELECT * FROM transactions WHERE id = $1 AND business_id = $2 FOR UPDATE', [isUuid(id) ? id : null, ctx.businessId]);
      if (!src) throw new NotFoundException('transaction not found');
      if (!['open', 'held', 'ordered'].includes(src.status)) throw new ConflictException('transaction is ' + src.status);
      if(src.hold_reference)throw new ConflictException('Card holds cannot be moved');
      if (src.promotions?.length) throw new ConflictException('promotional transactions cannot be moved');
      if (src.paid !== 0) throw new ConflictException('transactions with part payments cannot be moved');
      const toTable = isUuid(body?.tableId) ? body.tableId : null;
      const toTab = Number.isInteger(body?.tabNumber) ? (body.tabNumber as number) : null;
      if ((toTable ? 1 : 0) + (toTab ? 1 : 0) !== 1) throw new BadRequestException('give exactly one of tableId or tabNumber');
      if (toTable) {
        assertPermission(ctx, 'canAccessTablePlan', 'use tables');
        const [tb] = await q.query(
          'SELECT st.id FROM seating_tables st JOIN seating_areas sa ON sa.id = st.seating_area_id WHERE st.id = $1 AND st.business_id = $2 AND sa.location_id = $3',
          [toTable, ctx.businessId, src.location_id],
        );
        if (!tb) throw new BadRequestException('table not found at this location');
      } else {
        const [loc] = await q.query('SELECT * FROM locations WHERE id = $1', [src.location_id]);
        if (!loc.show_tabs || toTab! < 1 || toTab! > loc.number_of_tabs) throw new BadRequestException('tabNumber must be between 1 and ' + loc.number_of_tabs);
      }
      if ((toTable && src.table_id === toTable) || (toTab && src.tab_number === toTab)) throw new BadRequestException('choose a different table or tab');
      let [target] = await q.query(
        `SELECT * FROM transactions WHERE business_id = $1 AND location_id = $2 AND status IN ('open','held','ordered') AND id <> $3 AND ${toTable ? 'table_id = $4' : 'tab_number = $4'} FOR UPDATE`,
        [ctx.businessId, src.location_id, src.id, toTable ?? toTab],
      );
      if (target?.promotions?.length) throw new ConflictException('cannot merge into a promotional transaction');
      if (target && target.paid !== 0) throw new ConflictException('the target has part payments');
      const all = !Array.isArray(body?.items) || !body.items.length;
      const coversMoved = Number.isInteger(body?.covers) ? Math.max(0, Math.min(body.covers as number, src.covers ?? 0)) : all ? (src.covers ?? 0) : 0;
      if (all && !target) {
        await q.query('UPDATE transactions SET table_id = $2, tab_number = $3, updated_at = now() WHERE id = $1', [src.id, toTable, toTab]);
        await this.audit.log(ctx, { action: 'transaction.move', entity: 'transaction', entityId: src.id, before: { tableId: src.table_id, tabNumber: src.tab_number }, after: { tableId: toTable, tabNumber: toTab } }, q);
        return src.id as string;
      }
      if (!target) {
        const [{ n }] = await q.query('SELECT coalesce(max(txn_number), 0) + 1 AS n FROM transactions WHERE device_id = $1', [src.device_id]);
        [target] = await q.query(
          `INSERT INTO transactions (business_id, location_id, device_id, staff_id, user_id, end_of_day_id, txn_number, barcode, status, dining_option, price_mode, table_id, tab_number, ticket_number, covers)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,0) RETURNING *`,
          [ctx.businessId, src.location_id, src.device_id, ctx.staffId ?? src.staff_id, ctx.userId ?? null, src.end_of_day_id, n, 'RECB' + String(randomInt(1e9, 1e10 - 1)) + String(n % 100).padStart(2, '0'),
            src.status === 'ordered' ? 'ordered' : 'held', src.dining_option, src.price_mode, toTable, toTab, src.ticket_number],
        );
      }
      const parents = await q.query(`SELECT * FROM transaction_items WHERE transaction_id = $1 AND parent_item_id IS NULL AND status = 'active'`, [src.id]);
      const moves = all ? parents.map((p) => ({ itemId: p.id as string, quantity: Number(p.quantity) })) : body.items!;
      for (const [i, m] of moves.entries()) {
        const row = parents.find((p) => p.id === m.itemId);
        if (!row) throw new BadRequestException('items[' + i + '] is not an active line of this transaction');
        const have = Number(row.quantity);
        const qty = m.quantity === undefined ? have : Number(m.quantity);
        if (!(qty > 0) || qty > have + 1e-9 || (have > 0 && qty < 0)) throw new BadRequestException('items[' + i + '].quantity must be between 0 and ' + have);
        if (Math.abs(qty - have) < 1e-9) {
          await q.query('UPDATE transaction_items SET transaction_id = $2 WHERE id = $1 OR parent_item_id = $1', [row.id, target.id]);
        } else {
          await q.query('UPDATE transaction_items SET quantity = $2 WHERE id = $1 OR parent_item_id = $1', [row.id, have - qty]);
          const copyCols = `container_fee,product_id, category_id, mc_group_id, mc_option_id, name, unit_price, price_inc_tax, cost_price, tax_group_id, tax_rates, discount, refund_reason_id, original_item_id, notes, status, ordered_at, sort, is_misc, tax_exemptable, course_id, fired_at`;
          const [copy] = await q.query(
            `INSERT INTO transaction_items (business_id, transaction_id, parent_item_id, quantity, ${copyCols}) SELECT business_id, $2, NULL, $3, ${copyCols} FROM transaction_items WHERE id = $1 RETURNING id`,
            [row.id, target.id, qty],
          );
          await q.query(
            `INSERT INTO transaction_items (business_id, transaction_id, parent_item_id, quantity, ${copyCols}) SELECT business_id, $2, $3, $4, ${copyCols} FROM transaction_items WHERE parent_item_id = $1 AND status = 'active'`,
            [row.id, target.id, copy.id, qty],
          );
        }
      }
      if (coversMoved) {
        await q.query('UPDATE transactions SET covers = greatest(coalesce(covers,0) - $2, 0) WHERE id = $1', [src.id, coversMoved]);
        await q.query('UPDATE transactions SET covers = coalesce(covers,0) + $2 WHERE id = $1', [target.id, coversMoved]);
      }
      if (src.status === 'ordered' && target.status !== 'ordered') await q.query(`UPDATE transactions SET status = 'ordered' WHERE id = $1`, [target.id]);
      const [srcNow] = await q.query('SELECT * FROM transactions WHERE id = $1', [src.id]);
      const [tgtNow] = await q.query('SELECT * FROM transactions WHERE id = $1', [target.id]);
      await this.recalculate(q, srcNow);
      await this.recalculate(q, tgtNow);
      const [{ n: left }] = await q.query(`SELECT count(*)::int AS n FROM transaction_items WHERE transaction_id = $1 AND status = 'active'`, [src.id]);
      if (left === 0) await q.query(`UPDATE transactions SET status = 'cancelled', notes = coalesce(notes || ' ', '') || 'merged into ' || $2 WHERE id = $1`, [src.id, target.barcode]);
      await this.audit.log(ctx, { action: all ? 'transaction.merge' : 'transaction.move_items', entity: 'transaction', entityId: src.id, after: { targetId: target.id, items: moves.length, covers: coversMoved } }, q);
      return target.id as string;
    });
    return this.get(ctx, result);
  }

  async kitchenTickets(ctx: AuthContext, f: { status?: string; channelId?: string }) {
    const params: unknown[] = [ctx.businessId, ctx.locationId];
    let sql = 'SELECT * FROM kitchen_tickets WHERE business_id = $1 AND ($2::uuid IS NULL OR location_id = $2)';
    if (f.status) {
      params.push(f.status.split(','));
      sql += ' AND status = ANY($' + params.length + ')';
    }
    if (isUuid(f.channelId)) {
      params.push(f.channelId);
      sql += ' AND channel_id = $' + params.length;
    }
    sql += ' ORDER BY created_at LIMIT 500';
    return (await this.db.query(sql, params)).map((r) => toApi(r));
  }

  async updateTicket(ctx: AuthContext, id: string, status: string) {
    if (!['pending', 'printed', 'bumped'].includes(status)) throw new BadRequestException('status must be pending, printed or bumped');
    const [row] = await this.db.query(
      `UPDATE kitchen_tickets SET status = $3, bumped_at = CASE WHEN $3 = 'bumped' THEN now() ELSE bumped_at END WHERE id = $1 AND business_id = $2 RETURNING *`,
      [isUuid(id) ? id : null, ctx.businessId, status],
    );
    if (!row) throw new NotFoundException('ticket not found');
    return toApi(row);
  }

}
