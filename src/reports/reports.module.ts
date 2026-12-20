import { BadRequestException, ForbiddenException, Controller, Get, Injectable, Module, Param, Query, Res } from '@nestjs/common';
import { DatabaseService, type Row } from '../database/database.service.js';
import { type AuthContext, Ctx, RequirePermission } from '../auth/auth-context.js';
import { isUuid, toApi } from '../common/entity.js';
import { AuditService } from '../audit/audit.service.js';
import { CashModule, CashService } from '../cash/cash.module.js';

export interface ReportFilter {
  from?: string;
  to?: string;
  locationId?: string;
  deviceId?: string;
  staffId?: string;
  tz?: string;
}

/** Sales report dimensions (F147). Each maps to a SQL key / label expression. */
const DIMENSIONS: Record<string, { key: string; label: string; parentsOnly?: boolean; childrenOnly?: boolean }> = {
  products: { key: "coalesce(ti.product_id::text, 'misc:' || ti.name)", label: 'ti.name', parentsOnly: true },
  categories: { key: "coalesce(c.id::text, 'none')", label: "coalesce(c.name, 'No category')" },
  employees: { key: "coalesce(t.staff_id::text, 'none')", label: "coalesce(s.name, 'Back Office')" },
  locations: { key: 't.location_id::text', label: 'l.name' },
  'device-groups':{key:"coalesce(d.device_group,'Ungrouped')",label:"coalesce(d.device_group,'Ungrouped')"},
  devices: { key: "coalesce(t.device_id::text, 'none')", label: "coalesce(d.name, '-')" },
  suppliers: { key: "coalesce(p.supplier_id::text, 'none')", label: "coalesce(sup.name, 'No supplier')" },
  brands: { key: "coalesce(p.brand_id::text, 'none')", label: "coalesce(b.name, 'No brand')" },
  'customer-types': { key: "coalesce(cu.customer_type_id::text, 'none')", label: "coalesce(ct.name, 'No customer')" },
  'dining-options': { key: 't.dining_option', label: 't.dining_option' },
  'eat-in-eat-out': { key: 't.price_mode', label: "CASE t.price_mode WHEN 'eat_out' THEN 'Eat out' ELSE 'Eat in' END" },
  'wet-dry': { key: "CASE WHEN c.is_wet THEN 'wet' ELSE 'dry' END", label: "CASE WHEN c.is_wet THEN 'Wet' ELSE 'Dry' END" },
  size: { key: "coalesce(p.size, '-')", label: "coalesce(p.size, '-')" },
  modifiers: { key: 'ti.name', label: 'ti.name', childrenOnly: true },
  'time-intervals': { key: "to_char(t.completed_at AT TIME ZONE $TZ, 'HH24')", label: "to_char(t.completed_at AT TIME ZONE $TZ, 'HH24') || ':00'" },
  'time-period': { key: "to_char(t.completed_at AT TIME ZONE $TZ, 'YYYY-MM-DD')", label: "to_char(t.completed_at AT TIME ZONE $TZ, 'YYYY-MM-DD')" },
};

const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v as string | number | boolean);
  if(typeof v==='string'&&/^\s*[=+@-]/.test(s))return '"\''+s.replace(/"/g, '""')+'"';
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};

export function toCsv(rows: Row[]): string {
  if (!rows.length) return '';
  const cols = Object.keys(rows[0]);
  return [cols.join(','), ...rows.map((r) => cols.map((c) => csvCell(typeof r[c] === 'object' && r[c] !== null ? JSON.stringify(r[c]) : r[c])).join(','))].join('\n');
}

@Injectable()
export class ReportsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly cash: CashService,
    private readonly audit: AuditService,
  ) {}

  private timer?:ReturnType<typeof setInterval>;
  onApplicationBootstrap(){
    this.timer=setInterval(()=>void this.schedule().catch(()=>console.error('Unable to prepare scheduled deliveries')),60000);
    this.timer.unref();
  }
  onModuleDestroy(){clearInterval(this.timer)}
  async schedule(businessId?:string){
    // UTC calendar periods. A unique key prevents repeat sends across replicas.
    await this.db.query(`INSERT INTO message_outbox (business_id,channel,recipient,kind,payload,reference)
      SELECT business_id,'sms',phone,'booking reminder',jsonb_build_object('reference',id,'slot',slot,'covers',covers),'booking:'||id
      FROM web_orders WHERE ($1::uuid IS NULL OR business_id=$1) AND fulfilment='booking' AND status='confirmed' AND slot>now() AND slot<=now()+interval '24 hours'
      ON CONFLICT DO NOTHING`,[businessId??null]);
    const today=new Date();today.setUTCHours(0,0,0,0);
    const widgets=await this.db.query(`SELECT * FROM dashboard_widgets WHERE ($1::uuid IS NULL OR business_id=$1) AND frequency IN ('weekly','daily') AND recipient LIKE '%@%'`,[businessId??null]);
    for(const w of widgets){
      const weekly=w.frequency==='weekly';
      if(weekly&&today.getUTCDay()!==1)continue;
      const reference=w.id+':'+today.toISOString()
      if((await this.db.query('SELECT 1 FROM message_outbox WHERE business_id=$1 AND reference=$2',[w.business_id,reference])).length)continue;
      const ctx:AuthContext={type:'user',businessId:w.business_id,permissions:{}}
      const result=await this.run(ctx,w.report_key,{from:new Date(+today-(weekly?7:1)*86400000).toISOString(),to:today.toISOString(),tz:'UTC'},this.audit)
      await this.db.query("INSERT INTO message_outbox (business_id,channel,recipient,kind,payload,reference) VALUES ($1,'email',$2,'report',$3::text::jsonb,$4) ON CONFLICT DO NOTHING",[w.business_id,w.recipient,JSON.stringify({name:w.name,result}),reference]);
    }
  }

  async accounting(ctx:AuthContext,id:string,mode:string,f:ReportFilter){
    if(!ctx.isOwner||!isUuid(id))throw new ForbiddenException()
    const [app]=await this.db.query("SELECT app,location_id FROM installed_apps WHERE id=$1 AND business_id=$2 AND app IN ('QuickBooks','Sage Business Cloud','Xero')",[id,ctx.businessId])
    if(!app)throw new BadRequestException('Install an accounting app at this location')
    const r=await this.range(ctx,f)
    const params=[ctx.businessId,app.location_id,r.from,r.to]
    const filters=" WHERE business_id=$1 AND location_id=$2 AND status='completed' AND completed_at>=$3 AND completed_at<$4"
    let rows:Row[]
    if(mode==='daily')rows=(await this.run(ctx,'bookkeeping',{...f,locationId:app.location_id},this.audit)).items??[]
    else if(mode==='transactions')rows=await this.db.query("SELECT id,completed_at,customer_id,total AS gross,tax_total AS tax,total-tax_total-tip-container_fees AS net,tip,container_fees FROM transactions"+filters+" ORDER BY completed_at",params)
    else if(mode==='purchases')rows=await this.db.query("SELECT id,supplier_id,status,created_at,grn,lines FROM stock_documents WHERE business_id=$1 AND location_id=$2 AND created_at>=$3 AND created_at<$4 AND kind='purchase_order' AND status<>'draft'",params)
    else if(mode==='products')rows=await this.db.query("SELECT id,name,sku,sale_price,cost_price FROM products WHERE business_id=$1 AND NOT is_archived",[ctx.businessId])
    else if(mode==='customers')rows=await this.db.query('SELECT id,forename,surname,business_name,email_address FROM customers WHERE business_id=$1',[ctx.businessId])
    else if(mode==='suppliers')rows=await this.db.query('SELECT id,name,email_address FROM suppliers WHERE business_id=$1',[ctx.businessId])
    else throw new BadRequestException('Unknown posting type')
    await this.audit.log(ctx,{action:'accounting.export',entity:'app_install',entityId:id,after:{mode,count:rows.length}})
    return toCsv(rows.map(row=>({provider:app.app,location:app.location_id,...row})))
  }

  private async range(ctx: AuthContext, f: ReportFilter) {
    const to = f.to ? new Date(f.to) : new Date(Date.now() + 1000);
    const from = f.from ? new Date(f.from) : new Date(to.getTime() - 24 * 3600 * 1000);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw new BadRequestException('from/to must be ISO dates');
    let tz = f.tz;
    if (!tz) {
      const [l] = await this.db.query('SELECT time_zone FROM locations WHERE business_id = $1 ORDER BY is_default DESC LIMIT 1', [ctx.businessId]);
      tz = l?.time_zone ?? 'UTC';
    }
    if (!/^[A-Za-z_]+(\/[A-Za-z_+-]+)*$|^UTC$/.test(tz!)) throw new BadRequestException('invalid time zone');
    return { from: from.toISOString(), to: to.toISOString(), tz: tz! };
  }

  private scope(ctx: AuthContext, f: ReportFilter, params: unknown[]) {
    let sql = '';
    if (isUuid(f.locationId)) {
      params.push(f.locationId);
      sql += ' AND t.location_id = $' + params.length;
    }
    if (isUuid(f.deviceId)) {
      params.push(f.deviceId);
      sql += ' AND t.device_id = $' + params.length;
    }
    if (isUuid(f.staffId)) {
      params.push(f.staffId);
      sql += ' AND t.staff_id = $' + params.length;
    }
    return sql;
  }

  /** Grouped sales report over completed transactions. */
  async sales(ctx: AuthContext, dimension: string, f: ReportFilter) {
    const dim = DIMENSIONS[dimension];
    if (!dim) throw new BadRequestException('unknown report ' + dimension);
    const r = await this.range(ctx, f);
    const params: unknown[] = [ctx.businessId, r.from, r.to, r.tz];
    const scope = this.scope(ctx, f, params);
    const key = dim.key.replace(/\$TZ/g, '$4');
    const label = dim.label.replace(/\$TZ/g, '$4');
    const rows = await this.db.query(
      `SELECT ${key} AS key, ${label} AS label,
              sum(ti.quantity)::float AS quantity,
              sum(ti.net_amount + ti.discount_amount + ti.basket_discount_portion)::int AS gross,
              sum(ti.discount_amount + ti.basket_discount_portion)::int AS discounts,
              sum(ti.line_total)::int AS sales,
              sum(ti.tax_amount)::int AS tax,
              sum(round(ti.cost_price * ti.quantity))::int AS cost,
              count(DISTINCT t.id)::int AS transactions
         FROM transaction_items ti JOIN transactions t ON t.id = ti.transaction_id
         LEFT JOIN products p ON p.id = ti.product_id LEFT JOIN categories c ON c.id = ti.category_id
         LEFT JOIN staff s ON s.id = t.staff_id LEFT JOIN locations l ON l.id = t.location_id LEFT JOIN devices d ON d.id = t.device_id
         LEFT JOIN suppliers sup ON sup.id = p.supplier_id LEFT JOIN brands b ON b.id = p.brand_id
         LEFT JOIN customers cu ON cu.id = t.customer_id LEFT JOIN customer_types ct ON ct.id = cu.customer_type_id
        WHERE t.business_id = $1 AND t.status = 'completed' AND t.completed_at >= $2 AND t.completed_at < $3 AND ti.status = 'active' AND $4::text IS NOT NULL
          ${dim.parentsOnly ? 'AND ti.parent_item_id IS NULL' : ''} ${dim.childrenOnly ? 'AND ti.parent_item_id IS NOT NULL' : ''} ${scope}
        GROUP BY 1, 2 ORDER BY ${dimension.startsWith('time-') ? '1' : 'sales DESC'}`,
      params,
    );
    const items: Row[] = rows.map((x) => ({ ...x, net: x.sales - x.tax, profit: x.sales - x.tax - x.cost }));
    const totals = items.reduce(
      (t, x) => ({ quantity: t.quantity + x.quantity, gross: t.gross + x.gross, discounts: t.discounts + x.discounts, sales: t.sales + x.sales, tax: t.tax + x.tax, cost: t.cost + x.cost, net: t.net + x.net, profit: t.profit + x.profit }),
      { quantity: 0, gross: 0, discounts: 0, sales: 0, tax: 0, cost: 0, net: 0, profit: 0 },
    );
    return { report: dimension, ...r, items, totals };
  }

  async summary(ctx: AuthContext, f: ReportFilter): Promise<Row> {
    const r = await this.range(ctx, f);
    const params: unknown[] = [ctx.businessId, r.from, r.to];
    const scope = this.scope(ctx, f, params);
    const [s] = await this.db.query(
      `SELECT count(*)::int AS transactions, coalesce(sum(total) FILTER (WHERE total >= 0), 0)::int AS sales,
              coalesce(-sum(total) FILTER (WHERE total < 0), 0)::int AS refunds, coalesce(sum(total), 0)::int AS net_sales,
              coalesce(sum(discount_total), 0)::int AS discounts, coalesce(sum(tax_total), 0)::int AS tax, coalesce(sum(covers), 0)::int AS covers,
              count(*) FILTER (WHERE total < 0)::int AS refund_count
         FROM transactions t WHERE t.business_id = $1 AND t.status = 'completed' AND t.completed_at >= $2 AND t.completed_at < $3 ${scope}`,
      params,
    );
    const avg = s.transactions ? Math.round(s.net_sales / s.transactions) : 0;
    return { ...r, ...toApi(s), averageTransaction: avg };
  }

  /** Home dashboard (F145): today vs previous period, top products, hourly sales, tenders, low stock. */
  async dashboard(ctx: AuthContext, f: ReportFilter) {
    const r = await this.range(ctx, f);
    const span = new Date(r.to).getTime() - new Date(r.from).getTime();
    const prev = { ...f, from: new Date(new Date(r.from).getTime() - span).toISOString(), to: r.from, tz: r.tz };
    const [current, previous, top, hourly, tenders, open] = await Promise.all([
      this.summary(ctx, { ...f, ...r }),
      this.summary(ctx, prev),
      this.sales(ctx, 'products', { ...f, ...r }),
      this.sales(ctx, 'time-intervals', { ...f, ...r }),
      this.tenders(ctx, { ...f, ...r }),
      this.db.query(`SELECT count(*)::int AS n, coalesce(sum(total),0)::int AS value FROM transactions WHERE business_id = $1 AND status IN ('held','ordered')`, [ctx.businessId]),
    ]);
    const [low] = await this.db.query(
      `SELECT count(*)::int AS n FROM product_stock ps JOIN products p ON p.id = ps.product_id WHERE ps.business_id = $1 AND NOT p.is_archived AND ps.min_stock IS NOT NULL AND ps.current_stock <= ps.min_stock`,
      [ctx.businessId],
    );
    return {
      ...r,
      current,
      previous,
      topProducts: top.items.slice(0, 10),
      hourly: hourly.items,
      tenders: tenders.items,
      openOrders: open[0],
      lowStockCount: low.n,
    };
  }

  /** Later-phase reports: payments with PSP reference, offline card queue, payouts, tronc, lottery, DAVO set-aside. */
  private async later(ctx: AuthContext, key: string, f: ReportFilter): Promise<{ items: Row[] } & Row> {
    const r = await this.range(ctx, f);
    const params: unknown[] = [ctx.businessId, r.from, r.to];
    const scope = this.scope(ctx, f, params);
    const base = ` FROM tenders tn JOIN transactions t ON t.id = tn.transaction_id LEFT JOIN devices d ON d.id = t.device_id LEFT JOIN staff s ON s.id = tn.staff_id
      WHERE t.business_id = $1 AND t.status = 'completed' AND t.completed_at >= $2 AND t.completed_at < $3 ${scope}`;
    if (key === 'payments') {
      // F063: every card payment with the processor (PSP) reference the terminal returned.
      const items = await this.db.query(
        `SELECT t.completed_at, t.barcode AS receipt, d.name AS device, s.name AS staff, tn.name AS tender, tn.amount, tn.tip, tn.provider,
                tn.provider_ref AS psp_reference, tn.last4, coalesce(tn.offline_status, 'online') AS status ${base} AND tn.classification = 'card' ORDER BY t.completed_at DESC`,
        params,
      );
      return { report: key, ...r, items: items.map((x) => toApi(x)), totals: { amount: items.reduce((a, x) => a + x.amount, 0), count: items.length } };
    }
    if (key === 'offline-payments') {
      // F055: payments stored on the terminal while offline. Declined-on-sync payments are a loss borne by the merchant.
      const items = await this.db.query(
        `SELECT tn.id, t.completed_at, t.barcode AS receipt, d.name AS device, tn.amount, tn.offline_status AS status, tn.offline_resolved_at, tn.provider_ref
           ${base} AND tn.offline_status IS NOT NULL ORDER BY t.completed_at DESC`,
        params,
      );
      const sum = (st: string) => items.filter((x) => x.status === st).reduce((a, x) => a + x.amount, 0);
      return { report: key, ...r, items: items.map((x) => toApi(x)), totals: { pending: sum('pending'), approved: sum('approved'), declined: sum('declined'), merchantLoss: sum('declined') } };
    }
    if (key === 'payouts') {
      // F062: payouts estimated from settled card payments. Next-day (US) pays the next business day, standard two.
      const [b] = await this.db.query('SELECT payout_schedule, payout_account_last4, currency FROM businesses WHERE id = $1', [ctx.businessId]);
      params.push(r.tz);
      const rows = await this.db.query(
        `SELECT to_char(t.completed_at AT TIME ZONE $${params.length}, 'YYYY-MM-DD') AS day, sum(tn.amount)::int AS amount, count(*)::int AS count
           ${base} AND tn.classification = 'card' AND tn.provider IS NOT NULL AND tn.offline_status IS DISTINCT FROM 'pending' AND tn.offline_status IS DISTINCT FROM 'declined'
          GROUP BY 1 ORDER BY 1`,
        params,
      );
      const lag = b.payout_schedule === 'next_day' ? 1 : 2;
      const payoutDate = (day: string) => {
        const d = new Date(day + 'T00:00:00Z');
        for (let n = 0; n < lag; ) {
          d.setUTCDate(d.getUTCDate() + 1);
          if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) n++;
        }
        return d.toISOString().slice(0, 10);
      };
      const byPayout = new Map<string, Row>();
      for (const x of rows) {
        const date = payoutDate(x.day);
        const p = byPayout.get(date) ?? { payoutDate: date, salesDays: [] as string[], amount: 0, count: 0 };
        p.salesDays.push(x.day);
        p.amount += x.amount;
        p.count += x.count;
        byPayout.set(date, p);
      }
      const items = [...byPayout.values()].map((p) => ({ ...p, salesDays: (p.salesDays as string[]).join(' '), account: b.payout_account_last4 ? '••••' + b.payout_account_last4 : null, status: 'estimated' }));
      return { report: key, ...r, schedule: b.payout_schedule, currency: b.currency, items, note: 'Estimated from card payments recorded in this system; no processor payout feed is connected.' };
    }
    if (key === 'tronc') return this.tronc(ctx, f, r, params, scope);
    if (key === 'lottery') {
      params.push(r.tz);
      const tz = '$' + params.length;
      const sales = await this.db.query(
        `SELECT to_char(t.completed_at AT TIME ZONE ${tz}, 'YYYY-MM-DD') AS day, sum(ti.line_total)::int AS sales, sum(ti.quantity)::float AS quantity
           FROM transaction_items ti JOIN transactions t ON t.id = ti.transaction_id JOIN products p ON p.id = ti.product_id
          WHERE t.business_id = $1 AND t.status = 'completed' AND t.completed_at >= $2 AND t.completed_at < $3 AND ti.status = 'active' AND p.lottery ${scope} GROUP BY 1`,
        params,
      );
      const mparams: unknown[] = [ctx.businessId, r.from, r.to, r.tz];
      let mscope = '';
      if (isUuid(f.locationId)) { mparams.push(f.locationId); mscope += ' AND m.location_id = $' + mparams.length; }
      if (isUuid(f.deviceId)) { mparams.push(f.deviceId); mscope += ' AND m.device_id = $' + mparams.length; }
      const payouts = await this.db.query(
        `SELECT to_char(m.created_at AT TIME ZONE $4, 'YYYY-MM-DD') AS day, (-sum(m.amount))::int AS payouts, count(*)::int AS tickets
           FROM cash_movements m WHERE m.business_id = $1 AND m.kind = 'lottery_payout' AND m.created_at >= $2 AND m.created_at < $3 ${mscope} GROUP BY 1`,
        mparams,
      );
      const days = new Map<string, Row>();
      for (const x of sales) days.set(x.day, { day: x.day, sales: x.sales, quantity: x.quantity, payouts: 0, tickets: 0 });
      for (const x of payouts) days.set(x.day, { day: x.day, sales: 0, quantity: 0, ...days.get(x.day), payouts: x.payouts, tickets: x.tickets });
      const items: Row[] = [...days.values()].sort((a, b) => String(a.day).localeCompare(String(b.day))).map((x) => ({ ...x, net: x.sales - x.payouts }));
      return { report: key, ...r, items, totals: { sales: items.reduce((a, x) => a + x.sales, 0), payouts: items.reduce((a, x) => a + x.payouts, 0) } };
    }
    // tax-set-aside (F032): sales tax collected per day at locations with the DAVO app installed, i.e. the amount
    // DAVO would set aside. Bank transfers and state filing need a DAVO account and are not performed here.
    params.push(r.tz);
    const items = await this.db.query(
      `SELECT to_char(t.completed_at AT TIME ZONE $${params.length}, 'YYYY-MM-DD') AS day, l.name AS location, sum(t.tax_total)::int AS tax, count(*)::int AS transactions
         FROM transactions t JOIN locations l ON l.id = t.location_id JOIN installed_apps a ON a.location_id = t.location_id AND a.app = 'DAVO'
        WHERE t.business_id = $1 AND t.status = 'completed' AND t.completed_at >= $2 AND t.completed_at < $3 ${scope} GROUP BY 1, 2 ORDER BY 1, 2`,
      params,
    );
    return { report: key, ...r, items: items.map((x) => ({ ...x, setAside: x.tax, status: 'calculated' })), totals: { tax: items.reduce((a, x) => a + x.tax, 0) }, note: 'Transfers and filing require a DAVO account; not connected.' };
  }

  /**
   * Tronc (F046): pools gratuities (and optionally service charge) for the period and shares them between staff who
   * clocked in, by hours worked or equally. Falls back to the staff who took the tips when nobody clocked in.
   * Shares use largest-remainder rounding so they add up exactly to the pool.
   */
  private async tronc(ctx: AuthContext, f: ReportFilter & { method?: string }, r: { from: string; to: string; tz: string }, params: unknown[], scope: string) {
    const [b] = await this.db.query('SELECT tronc_method, tronc_include_service_charge FROM businesses WHERE id = $1', [ctx.businessId]);
    const method = f.method === 'equal' || f.method === 'hours' ? f.method : b.tronc_method;
    const period = `t.business_id = $1 AND t.status = 'completed' AND t.completed_at >= $2 AND t.completed_at < $3 ${scope}`;
    const [tips] = await this.db.query(`SELECT coalesce(sum(tn.tip), 0)::int AS v FROM tenders tn JOIN transactions t ON t.id = tn.transaction_id WHERE ${period}`, params);
    const [service] = await this.db.query(`SELECT coalesce(sum(t.service_charge), 0)::int AS v FROM transactions t WHERE ${period}`, params);
    const pool = { tips: tips.v as number, service: service.v as number };
    const total = pool.tips + (b.tronc_include_service_charge ? pool.service : 0);
    const cparams: unknown[] = [ctx.businessId, r.from, r.to];
    let cscope = '';
    if (isUuid(f.locationId)) { cparams.push(f.locationId); cscope = ' AND c.location_id = $' + cparams.length; }
    let staff: Row[] = await this.db.query(
      `SELECT s.id, s.name, sum(extract(epoch FROM (least(coalesce(c.ended_at, now()), $3::timestamptz) - greatest(c.started_at, $2::timestamptz))) / 3600)::float AS hours
         FROM clockings c JOIN staff s ON s.id = c.staff_id
        WHERE c.business_id = $1 AND c.started_at < $3 AND coalesce(c.ended_at, now()) > $2 ${cscope} GROUP BY s.id, s.name HAVING sum(extract(epoch FROM (least(coalesce(c.ended_at, now()), $3::timestamptz) - greatest(c.started_at, $2::timestamptz)))) > 0 ORDER BY s.name`,
      cparams,
    );
    let basis = method;
    if (!staff.length) {
      staff = await this.db.query(
        `SELECT DISTINCT s.id, s.name, 0::float AS hours FROM tenders tn JOIN transactions t ON t.id = tn.transaction_id JOIN staff s ON s.id = tn.staff_id
          WHERE t.business_id = $1 AND t.status = 'completed' AND t.completed_at >= $2 AND t.completed_at < $3 AND tn.tip > 0 ${scope} ORDER BY s.name`,
        params,
      );
      basis = 'equal';
    }
    const weights = staff.map((x) => (basis === 'hours' ? Number(x.hours) : 1));
    const sumW = weights.reduce((a, w) => a + w, 0);
    const exact = weights.map((w) => (sumW ? (total * w) / sumW : 0));
    const shares = exact.map((x) => Math.floor(x));
    let left = total - shares.reduce((a, x) => a + x, 0);
    for (const i of exact.map((x, i) => [x - Math.floor(x), i] as const).sort((a, b) => b[0] - a[0]).map(([, i]) => i)) {
      if (left <= 0) break;
      shares[i]++;
      left--;
    }
    const items = staff.map((x, i) => ({ staffId: x.id, staff: x.name, hours: Math.round(Number(x.hours) * 100) / 100, share: shares[i] ?? 0 }));
    return { report: 'tronc', ...r, method: basis, items, totals: { tips: pool.tips, serviceCharge: b.tronc_include_service_charge ? pool.service : 0, pool: total, distributed: shares.reduce((a, x) => a + x, 0) } };
  }

  async gratuities(ctx:AuthContext,f:ReportFilter){
    const r=await this.range(ctx,f)
    const params:unknown[]=[ctx.businessId,r.from,r.to]
    const scope=this.scope(ctx,f,params)
    const items=await this.db.query("SELECT s.name AS staff,tn.classification,sum(tn.tip)::int AS amount,count(*)::int AS count FROM tenders tn JOIN transactions t ON t.id=tn.transaction_id LEFT JOIN staff s ON s.id=tn.staff_id WHERE t.business_id=$1 AND t.status='completed' AND t.completed_at>=$2 AND t.completed_at<$3 AND tn.tip>0 "+scope+" GROUP BY 1,2 ORDER BY 1,2",params)
    return {report:'gratuities',...r,items}
  }

  async tenders(ctx: AuthContext, f: ReportFilter) {
    const r = await this.range(ctx, f);
    const params: unknown[] = [ctx.businessId, r.from, r.to];
    const scope = this.scope(ctx, f, params);
    const rows = await this.db.query(
      `SELECT tn.tender_type_id AS key, tn.name AS label, tn.classification, count(*)::int AS count, sum(tn.amount)::int AS amount, sum(tn.change_given)::int AS change_given
         FROM tenders tn JOIN transactions t ON t.id = tn.transaction_id
        WHERE t.business_id = $1 AND t.status = 'completed' AND t.completed_at >= $2 AND t.completed_at < $3 ${scope}
        GROUP BY 1, 2, 3 ORDER BY amount DESC`,
      params,
    );
    return { report: 'tenders', ...r, items: rows.map((x) => toApi(x)), totals: { amount: rows.reduce((s, x) => s + x.amount, 0), count: rows.reduce((s, x) => s + x.count, 0) } };
  }

  async covers(ctx: AuthContext, f: ReportFilter) {
    const r = await this.range(ctx, f);
    const params: unknown[] = [ctx.businessId, r.from, r.to, r.tz];
    const scope = this.scope(ctx, f, params);
    const rows = await this.db.query(
      `SELECT to_char(t.completed_at AT TIME ZONE $4, 'YYYY-MM-DD') AS label, coalesce(sum(t.covers),0)::int AS covers, sum(t.total)::int AS sales, count(*)::int AS transactions
         FROM transactions t WHERE t.business_id = $1 AND t.status = 'completed' AND t.completed_at >= $2 AND t.completed_at < $3 ${scope} GROUP BY 1 ORDER BY 1`,
      params,
    );
    return { report: 'covers', ...r, items: rows.map((x) => ({ ...x, perCover: x.covers ? Math.round(x.sales / x.covers) : null })) };
  }

  async timeComparison(ctx: AuthContext, f: ReportFilter) {
    const r = await this.range(ctx, f);
    const span = new Date(r.to).getTime() - new Date(r.from).getTime();
    const prevFilter = { ...f, from: new Date(new Date(r.from).getTime() - span).toISOString(), to: r.from };
    const [current, previous] = await Promise.all([this.summary(ctx, { ...f, ...r }), this.summary(ctx, prevFilter)]);
    const change = (a: number, b: number) => (b ? Math.round(((a - b) / Math.abs(b)) * 1000) / 10 : null);
    return {
      report: 'time-comparison',
      current,
      previous,
      change: { netSales: change(current.netSales as number, previous.netSales as number), transactions: change(current.transactions as number, previous.transactions as number) },
    };
  }

  /** Ordered products (F146): items on open/ordered transactions not yet paid. */
  async orderedProducts(ctx: AuthContext, f: ReportFilter) {
    const params: unknown[] = [ctx.businessId];
    const scope = this.scope(ctx, f, params);
    const rows = await this.db.query(
      `SELECT ti.name AS label, sum(ti.quantity)::float AS quantity, sum(ti.line_total)::int AS value, count(DISTINCT t.id)::int AS transactions
         FROM transaction_items ti JOIN transactions t ON t.id = ti.transaction_id
        WHERE t.business_id = $1 AND t.status = 'ordered' AND ti.ordered_at IS NOT NULL AND ti.status = 'active' AND ti.parent_item_id IS NULL ${scope}
        GROUP BY 1 ORDER BY quantity DESC`,
      params,
    );
    return { report: 'ordered-products', items: rows };
  }

  async auditReport(ctx: AuthContext, action: string[], f: ReportFilter, audit: AuditService) {
    const r = await this.range(ctx, f);
    const all = [];
    for (const a of action) all.push(...(await audit.list(ctx, { action: a, from: r.from, to: r.to, limit: 1000 })));
    return { ...r, items: all.sort((x, y) => String(y.createdAt).localeCompare(String(x.createdAt))) };
  }

  async run(ctx: AuthContext, key: string, f: ReportFilter, audit: AuditService): Promise<{ items?: Row[] } & Row> {
    if (['payments', 'offline-payments', 'payouts', 'tronc', 'lottery', 'tax-set-aside'].includes(key)) return this.later(ctx, key, f);
    if(['satisfaction','bookkeeping','tax-day','tax-month','tax-quarter','tax-year','container-fees','promotions','customers','signups','credit'].includes(key)){
      const r=await this.range(ctx,f)
      const params:unknown[]=[ctx.businessId,r.from,r.to]
      const scope=this.scope(ctx,f,params)
      const filter=" WHERE t.business_id=$1 AND t.status='completed' AND t.completed_at>=$2 AND t.completed_at<$3 "+scope
      let sql:string
      if(key==='satisfaction')sql='SELECT t.completed_at,t.satisfaction AS stars,t.review FROM transactions t '+filter+' AND t.satisfaction IS NOT NULL ORDER BY t.completed_at DESC'
      else if(key==='container-fees')sql='SELECT i.name,sum(i.quantity) AS quantity, sum(round(i.quantity*i.container_fee))::int AS amount FROM transaction_items i JOIN transactions t ON t.id=i.transaction_id '+filter+" AND i.status='active' AND i.container_fee>0 GROUP BY i.name"
      else if(key==='promotions')sql="SELECT p->>'name' AS label,sum((p->>'times')::int)::int AS count,sum((p->>'amount')::int)::int AS amount FROM transactions t CROSS JOIN LATERAL jsonb_array_elements(t.promotions) p "+filter+" GROUP BY 1"
      else if(key==='customers'||key==='signups'||key==='credit'){
        const criteria=key==='signups'?' AND c.created_at>=$2 AND c.created_at<$3':key==='credit'?' AND c.max_credit>0':''
        sql="SELECT c.forename,c.surname,c.created_at,c.max_credit,c.current_balance,c.current_points,count(t.id)::int AS visits,coalesce(sum(t.total),0)::int AS sales FROM customers c LEFT JOIN transactions t ON t.customer_id=c.id AND t.status='completed' AND t.completed_at>=$2 AND t.completed_at<$3 "+scope+" WHERE c.business_id=$1 "+criteria+" GROUP BY c.id ORDER BY sales DESC"
      }else{
        const period=key==='bookkeeping'?'day':key.slice(4);
        params.push(r.tz)
        sql="SELECT date_trunc('"+period+"',t.completed_at AT TIME ZONE $"+params.length+") AS period,count(*)::int AS transactions,sum(t.total)::int AS gross,sum(t.tax_total)::int AS tax,sum(t.total-t.tax_total-t.tip-t.container_fees)::int AS net,sum(t.tip)::int AS tips,sum(t.container_fees)::int AS deposits,sum(t.discount_total)::int AS discounts FROM transactions t "+filter+" GROUP BY 1 ORDER BY 1"
      }
      return {report:key,...r,items:(await this.db.query(sql,params)).map(x=>toApi(x))}
    }
    switch (key) {
      case 'dashboard':
        return this.dashboard(ctx, f);
      case 'sales-summary':
      case 'SalesSummary':
        return this.summary(ctx, f);
      case 'time-comparison':
        return this.timeComparison(ctx, f);
      case 'gratuities': return this.gratuities(ctx,f);
      case 'tenders':
        return this.tenders(ctx, f);
      case 'covers':
        return this.covers(ctx, f);
      case 'ordered-products':
        return this.orderedProducts(ctx, f);
      case 'end-of-day':
      case 'EndOfDay':
        return { report: 'end-of-day', items: await this.cash.list(ctx, f) };
      case 'float-adjustments':
      case 'FloatAdjustment':
        return { report: 'float-adjustments', items: await this.cash.movements(ctx, 'float_adjust', f) };
      case 'petty-cash':
      case 'PettyCash':
        return { report: 'petty-cash', items: await this.cash.movements(ctx, 'petty_cash', f) };
      case 'no-sales':
        return { report: 'no-sales', items: await this.cash.movements(ctx, 'no_sale', f) };
      case 'voids':
        return { report: 'voids', ...(await this.auditReport(ctx, ['line.void', 'line.delete'], f, audit)) };
      case 'discounts':
        return { report: 'discounts', ...(await this.auditReport(ctx, ['line.discount', 'basket.discount','cash.discount'], f, audit)) };
      case 'refunds':
        return {
          report: 'refunds',
          items: (await this.db.query(
            `SELECT t.id, t.barcode, t.completed_at, t.total, s.name AS staff_name, ti.name, ti.quantity, ti.line_total, rr.name AS reason, rr.return_to_stock
               FROM transactions t JOIN transaction_items ti ON ti.transaction_id = t.id LEFT JOIN refund_reasons rr ON rr.id = ti.refund_reason_id LEFT JOIN staff s ON s.id = t.staff_id
              WHERE t.business_id = $1 AND t.status = 'completed' AND ti.quantity < 0 AND ti.parent_item_id IS NULL AND t.completed_at >= $2 AND t.completed_at < $3 ORDER BY t.completed_at DESC`,
            [ctx.businessId, (await this.range(ctx, f)).from, (await this.range(ctx, f)).to],
          )).map((x) => toApi(x)),
        };
      default:
        if (key.startsWith('sales-')) return this.sales(ctx, key.slice(6), f);
        return this.sales(ctx, key, f);
    }
  }
}

@Controller('v1/reports')
export class ReportsController {
  constructor(
    private readonly reports: ReportsService,
    private readonly audit: AuditService,
  ) {}

  @Get('accounting/:id/:mode')
  @RequirePermission('canAccessBackOffice')
  async accounting(@Ctx() ctx:AuthContext,@Param('id') id:string,@Param('mode') mode:string,@Query() f:ReportFilter,@Res({passthrough:true}) res:{setHeader:(k:string,v:string)=>void}){
    const data=await this.reports.accounting(ctx,id,mode,f)
    res.setHeader('Content-Type','text/csv; charset=utf-8')
    return data
  }
  @Get('products/summary')
  @RequirePermission('canAccessBackOffice', 'canSeeEndOfDayReport')
  products(@Ctx() ctx: AuthContext, @Query() q: ReportFilter) {
    return this.reports.sales(ctx, 'products', q);
  }

  /** Generic report endpoint. ?format=csv exports (BL079). */
  @Get(':reportKey')
  @RequirePermission('canAccessBackOffice', 'canSeeEndOfDayReport')
  async run(@Ctx() ctx: AuthContext, @Param('reportKey') key: string, @Query() q: ReportFilter & { format?: string }, @Res({ passthrough: true }) res: { setHeader: (k: string, v: string) => void }) {
    const result = await this.reports.run(ctx, key, q, this.audit);
    if (q.format === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="' + key.replace(/[^\w-]/g, '') + '.csv"');
      return toCsv((result.items ?? [result]) as Row[]);
    }
    return result;
  }
}

@Controller('v1/audit')
export class AuditController {
  constructor(private readonly audit: AuditService) {}

  @Get()
  @RequirePermission('canAccessBackOffice')
  list(@Ctx() ctx: AuthContext, @Query() q: { action?: string; from?: string; to?: string; limit?: string }) {
    return this.audit.list(ctx, { ...q, limit: q.limit ? Number(q.limit) : undefined });
  }
}

@Module({ imports: [CashModule], controllers: [ReportsController, AuditController], providers: [ReportsService] })
export class ReportsModule {}
