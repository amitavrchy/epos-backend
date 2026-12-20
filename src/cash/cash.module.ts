import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, HttpCode, Injectable, Module, NotFoundException, Param, Post, Query } from '@nestjs/common';
import { DatabaseService, type Queryable, type Row } from '../database/database.service.js';
import { AuditService } from '../audit/audit.service.js';
import { AllowTokens, type AuthContext, Ctx, assertPermission, hasPermission } from '../auth/auth-context.js';
import { isUuid, toApi } from '../common/entity.js';

export interface EodReport {
  endOfDayId: string;
  deviceId: string;
  startTime: string;
  repayments:number;
  openingFloat: number;
  transactionCount: number;
  sales: number;
  refunds: number;
  cashRoundedAdjustment:number;
  discounts: number;
  tax: number;
  net: number;
  floatAdjustments: number;
  pettyCash: number;
  lotteryPayouts: number;
  noSales: number;
  tenders: Array<{ tenderTypeId: string; name: string; classification: string; amount: number; count: number; expected: number }>;
  expectedCash: number;
  checklist: { openTransactions: number; heldTransactions: number; openTabs: number };
  voids: Array<{ action: string; staffName: string | null; at: string; reason: string | null; line: string; amount: number }>;
}

@Injectable()
export class CashService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  private timer?:ReturnType<typeof setInterval>;
  onApplicationBootstrap(){
    this.timer=setInterval(()=>void this.autoClose().catch((e:Error)=>console.error('Automatic till close failed',e.message)),60000);
    this.timer.unref();
  }
  onModuleDestroy(){clearInterval(this.timer)}

  async autoClose(){
    const due=await this.db.query(`SELECT e.id,e.device_id,e.business_id FROM end_of_days e JOIN devices d ON d.id=e.device_id JOIN businesses b ON b.id=e.business_id
      WHERE e.status='open' AND (now()-e.start_time>=interval '8 days' OR
       (d.auto_close AND (e.start_time AT TIME ZONE b.timezone)<date_trunc('day',(now() AT TIME ZONE b.timezone)-interval '5 hours')+interval '5 hours'))`);
    for(const row of due){
      const ctx:AuthContext={businessId:row.business_id,deviceId:row.device_id,type:'device',permissions:{canRunEndOfDay:true}};
      try{await this.close(ctx,row.device_id,{counted:{},notes:'Automatic close · no physical count'},row.id)}
      catch(e){if(!(e instanceof ConflictException))throw e}
    }
  }

  private async device(ctx: AuthContext, deviceId: string, q: Queryable = this.db) {
    if (!isUuid(deviceId)) throw new NotFoundException('device not found');
    if (ctx.type === 'staff' && ctx.deviceId !== deviceId) throw new ForbiddenException('till operations are only allowed on your own device');
    const [d] = await q.query('SELECT * FROM devices WHERE id = $1 AND business_id = $2', [deviceId, ctx.businessId]);
    if (!d) throw new NotFoundException('device not found');
    return d;
  }

  private async openEod(ctx: AuthContext, deviceId: string, q: Queryable = this.db): Promise<Row | undefined> {
    const [e] = await q.query(`SELECT * FROM end_of_days WHERE device_id = $1 AND business_id = $2 AND status = 'open'`, [deviceId, ctx.businessId]);
    return e;
  }

  private async requireOpen(ctx: AuthContext, deviceId: string, q: Queryable) {
    const e = await this.openEod(ctx, deviceId, q);
    if (!e) throw new ConflictException({ code: 'TILL_NOT_OPEN', message: 'the till is closed; enter the opening float first' });
    return e;
  }

  /** BL025: the float prompt appears when there is no open day (i.e. the previous End of Day was completed). */
  async current(ctx: AuthContext, deviceId: string) {
    await this.device(ctx, deviceId);
    const open = await this.openEod(ctx, deviceId);
    const [last] = await this.db.query(`SELECT * FROM end_of_days WHERE device_id = $1 AND status = 'closed' ORDER BY end_time DESC LIMIT 1`, [deviceId]);
    return {reminder:!!open && Date.now()-new Date(open.start_time).getTime()>=2*86400000, open: open ? toApi(open) : null, needsFloat: !open, lastClosed: last ? toApi(last) : null };
  }

  async open(ctx: AuthContext, deviceId: string, body: { float: number }) {
    const float = body?.float;
    if (!Number.isInteger(float) || float < 0) throw new BadRequestException('float must be a non-negative integer (minor units)');
    return this.db.tx(async (q) => {
      const d = await this.device(ctx, deviceId, q);
      if (await this.openEod(ctx, deviceId, q)) throw new ConflictException('the till is already open');
      const [{ n }] = await q.query('SELECT count(*)::int + 1 AS n FROM end_of_days WHERE device_id = $1', [deviceId]);
      const [row] = await q.query(
        `INSERT INTO end_of_days (business_id, location_id, device_id, opening_staff_id, opening_float, reference_code) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
        [ctx.businessId, d.location_id, d.id, ctx.staffId ?? null, float, 'EOD-' + d.name.replace(/\W+/g, '').slice(0, 8).toUpperCase() + '-' + n],
      );
      await this.audit.log(ctx, { action: 'till.open', entity: 'end_of_day', entityId: row.id, after: { float } }, q);
      return toApi(row);
    });
  }

  private async movement(ctx: AuthContext, deviceId: string, kind: 'float_adjust' | 'petty_cash' | 'no_sale' | 'lottery_payout', amount: number, reasonId: string | undefined, note: string | undefined, reasonText?: string) {
    return this.db.tx(async (q) => {
      const d = await this.device(ctx, deviceId, q);
      const eod = await this.requireOpen(ctx, deviceId, q);
      let reasonName: string | null = reasonText ?? null;
      const reasonKind = kind === 'float_adjust' ? 'float_adjust' : kind;
      if (reasonId && kind !== 'lottery_payout') {
        const [r] = await q.query('SELECT name FROM cash_reasons WHERE id = $1 AND business_id = $2 AND kind = $3 AND NOT is_deleted', [reasonId, ctx.businessId, reasonKind]);
        if (!r) throw new BadRequestException('reason not found');
        reasonName = r.name;
      }
      const [row] = await q.query(
        `INSERT INTO cash_movements (business_id, end_of_day_id, device_id, location_id, kind, amount, reason_id, reason, note, staff_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
        [ctx.businessId, eod.id, d.id, d.location_id, kind, amount, reasonId ?? null, reasonName, note ?? null, ctx.staffId ?? null],
      );
      await this.audit.log(ctx, { action: 'cash.' + kind, entity: 'end_of_day', entityId: eod.id, reason: reasonName, after: { amount, note } }, q);
      return { ...toApi(row), openDrawer: true };
    });
  }

  /** Float adjustment: positive adds cash to the drawer, negative removes it (F038). */
  floatAdjust(ctx: AuthContext, deviceId: string, body: { amount: number; reasonId?: string; note?: string }) {
    assertPermission(ctx, 'canAdjustFloat', 'adjust the float');
    if (!Number.isInteger(body?.amount) || body.amount === 0) throw new BadRequestException('amount must be a non-zero integer (minor units)');
    return this.movement(ctx, deviceId, 'float_adjust', body.amount, body.reasonId, body.note);
  }

  /**
   * Lottery payout (F047): a prize paid from the drawer, recorded as a negative cash movement with the ticket
   * reference. Needs the Lottery app installed at the till's location and the role's canUsePayouts permission.
   */
  async lotteryPayout(ctx: AuthContext, deviceId: string, body: { amount: number; ticket?: string; note?: string }) {
    assertPermission(ctx, 'canUsePayouts', 'pay lottery prizes');
    if (!Number.isInteger(body?.amount) || body.amount <= 0 || body.amount > 10000000) throw new BadRequestException('amount must be a positive integer (minor units)');
    const ticket = String(body.ticket ?? '').trim();
    if (!/^[A-Za-z0-9-]{4,40}$/.test(ticket)) throw new BadRequestException('Scan or enter the winning ticket reference');
    const [app] = await this.db.query("SELECT 1 FROM installed_apps a JOIN devices d ON d.location_id = a.location_id WHERE d.id = $1 AND a.business_id = $2 AND a.app = 'Lottery'", [deviceId, ctx.businessId]);
    if (!app) throw new BadRequestException('Install the Lottery app for this location');
    const [dup] = await this.db.query("SELECT 1 FROM cash_movements WHERE business_id = $1 AND kind = 'lottery_payout' AND reason = $2", [ctx.businessId, ticket]);
    if (dup) throw new ConflictException('This ticket has already been paid');
    const note = body.note ? String(body.note).slice(0, 200) : undefined;
    return this.movement(ctx, deviceId, 'lottery_payout', -body.amount, undefined, note, ticket);
  }

  /** Petty cash paid out of the drawer; stored as a negative cash movement. */
  pettyCash(ctx: AuthContext, deviceId: string, body: { amount: number; reasonId?: string; note?: string }) {
    assertPermission(ctx, 'canUsePettyCash', 'use petty cash');
    if (!Number.isInteger(body?.amount) || body.amount <= 0) throw new BadRequestException('amount must be a positive integer (minor units)');
    return this.movement(ctx, deviceId, 'petty_cash', -body.amount, body.reasonId, body.note);
  }

  /** No Sale: opens the drawer with a reason (F035). */
  noSale(ctx: AuthContext, deviceId: string, body: { reasonId?: string; note?: string }) {
    assertPermission(ctx, 'canUseNoSale', 'use No Sale');
    return this.movement(ctx, deviceId, 'no_sale', 0, body?.reasonId, body?.note);
  }

  async buildReport(ctx: AuthContext, eod: Row, q: Queryable = this.db): Promise<EodReport> {
    const [agg] = await q.query(
      `SELECT count(*)::int AS n, coalesce(sum(total) FILTER (WHERE total > 0), 0)::int AS sales, coalesce(sum(total) FILTER (WHERE total < 0), 0)::int AS refunds,
              coalesce(sum(cash_adjustment),0)::int AS rounding,coalesce(sum(discount_total), 0)::int AS discounts, coalesce(sum(tax_total), 0)::int AS tax, coalesce(sum(total), 0)::int AS net
         FROM transactions WHERE end_of_day_id = $1 AND status = 'completed'`,
      [eod.id],
    );
    const tenders = await q.query(
      `SELECT tt.id, tt.name, tt.classification, coalesce(sum(tn.amount), 0)::int AS amount, count(tn.id)::int AS count
         FROM tender_types tt LEFT JOIN tenders tn ON tn.tender_type_id = tt.id AND tn.transaction_id IN (SELECT id FROM transactions WHERE end_of_day_id = $1 AND status = 'completed')
        WHERE tt.business_id = $2 GROUP BY tt.id, tt.name, tt.classification, tt.till_order ORDER BY tt.till_order`,
      [eod.id, ctx.businessId],
    );
    const [mv] = await q.query(
      `SELECT coalesce(sum(amount) FILTER (WHERE kind = 'float_adjust'), 0)::int AS float_adj, coalesce(sum(amount) FILTER (WHERE kind = 'petty_cash'), 0)::int AS petty, coalesce(sum(amount) FILTER (WHERE kind = 'lottery_payout'), 0)::int AS lottery,
              count(*) FILTER (WHERE kind = 'no_sale')::int AS no_sales FROM cash_movements WHERE end_of_day_id = $1`,
      [eod.id],
    );
    const [chk] = await q.query(
      `SELECT count(*) FILTER (WHERE status = 'open')::int AS open, count(*) FILTER (WHERE status IN ('held','ordered'))::int AS held,
              count(*) FILTER (WHERE status IN ('held','ordered') AND (tab_number IS NOT NULL OR table_id IS NOT NULL))::int AS tabs
         FROM transactions WHERE device_id = $1 AND status IN ('open','held','ordered')`,
      [eod.device_id],
    );
    const voids = await q.query(
      `SELECT a.action, a.created_at, a.reason, a.before, s.name AS staff_name FROM audit_logs a LEFT JOIN staff s ON s.id = a.staff_id
        WHERE a.business_id = $1 AND a.device_id = $2 AND a.created_at >= $3 AND a.action IN ('line.void','line.delete') ORDER BY a.created_at`,
      [ctx.businessId, eod.device_id, eod.start_time],
    );
    const cashTendered = tenders.filter((t) => t.classification === 'cash').reduce((s, t) => s + t.amount, 0);
    const [repayments]=await q.query('SELECT coalesce(sum(amount),0)::int AS total FROM repayments WHERE end_of_day_id=$1',[eod.id]);
    const expectedCash = repayments.total + eod.opening_float + cashTendered + mv.float_adj + mv.petty + mv.lottery;
    return {
      endOfDayId: eod.id,
      deviceId: eod.device_id,
      startTime: new Date(eod.start_time).toISOString(),
      repayments:repayments.total,
      openingFloat: eod.opening_float,
      transactionCount: agg.n,
      sales: agg.sales,
      refunds: agg.refunds,
      cashRoundedAdjustment:agg.rounding,
      discounts: agg.discounts,
      tax: agg.tax,
      net: agg.net,
      floatAdjustments: mv.float_adj,
      pettyCash: mv.petty,
      lotteryPayouts: mv.lottery,
      noSales: mv.no_sales,
      tenders: tenders.map((t) => ({
        tenderTypeId: t.id,
        name: t.name,
        classification: t.classification,
        amount: t.amount,
        count: t.count,
        expected: t.classification === 'cash' ? expectedCash : t.amount,
      })),
      expectedCash,
      checklist: { openTransactions: chk.open, heldTransactions: chk.held, openTabs: chk.tabs },
      voids: voids.map((v) => ({
        action: v.action,
        staffName: v.staff_name,
        at: new Date(v.created_at).toISOString(),
        reason: v.reason,
        line: v.before?.name ?? '',
        amount: v.before?.lineTotal ?? 0,
      })),
    };
  }

  /** Blind End of Day (BL027): roles without canSeeEndOfDayReport do not see expected figures. */
  private blind(ctx: AuthContext, r: EodReport): EodReport | Omit<EodReport, 'expectedCash'> {
    if (hasPermission(ctx, 'canSeeEndOfDayReport')) return r;
    const { expectedCash: _e, ...rest } = r;
    return { ...rest, tenders: rest.tenders.map((t) => ({ ...t, expected: 0, amount: 0 })), sales: 0, refunds: 0, net: 0 } as Omit<EodReport, 'expectedCash'>;
  }

  async summary(ctx: AuthContext, deviceId: string) {
    await this.device(ctx, deviceId);
    const eod = await this.openEod(ctx, deviceId);
    if (!eod) throw new ConflictException({ code: 'TILL_NOT_OPEN', message: 'the till is not open' });
    return this.blind(ctx, await this.buildReport(ctx, eod));
  }

  /** Close Till (F039, BL026): counted vs expected per tender, variance, then the day is immutable (BL029). */
  async close(ctx: AuthContext, deviceId: string, body: { counted: Record<string, number>; notes?: string },automaticId?:string) {
    assertPermission(ctx, 'canRunEndOfDay', 'close the till');
    const counted = body?.counted ?? {};
    if (typeof counted !== 'object' || Array.isArray(counted)) throw new BadRequestException('counted must be an object of tenderTypeId => amount');
    for (const [k, v] of Object.entries(counted)) {
      if (!isUuid(k) || !Number.isInteger(v) || v < 0) throw new BadRequestException('counted amounts must be non-negative integers keyed by tender type id');
    }
    const closed = await this.db.tx(async (q) => {
      await this.device(ctx, deviceId, q);
      await q.query('SELECT id FROM devices WHERE id=$1 FOR UPDATE',[deviceId]);
      const [eod] = await q.query(`SELECT * FROM end_of_days WHERE device_id = $1 AND business_id = $2 AND status = 'open' FOR UPDATE`, [deviceId, ctx.businessId]);
      if (!eod) throw new ConflictException('the till is not open');
      if(automaticId&&automaticId!==eod.id)throw new ConflictException('Till day changed');
      const report = await this.buildReport(ctx, eod, q);
      const lines = report.tenders.map((t) => {
        const c = automaticId?t.expected:counted[t.tenderTypeId] ?? (t.classification === 'cash' ? 0 : t.expected);
        return { ...t, counted: c, variance: c - t.expected };
      });
      const cash = lines.filter((l) => l.classification === 'cash');
      const countedCash = cash.reduce((s, l) => s + l.counted, 0);
      const variance = lines.reduce((s, l) => s + l.variance, 0);
      const [row] = await q.query(
        `UPDATE end_of_days SET status = 'closed', end_time = now(), closing_staff_id = $2, report = $3::text::jsonb, counted = $4::text::jsonb,
           expected_cash = $5, counted_cash = $6, variance = $7, notes = $8 WHERE id = $1 RETURNING *`,
        [eod.id, ctx.staffId ?? null, JSON.stringify({ ...report, automatic:!!automaticId, tenders: lines }), JSON.stringify(counted), report.expectedCash, automaticId?null:countedCash, automaticId?null:variance, body?.notes ?? null],
      );
      // BL066: ticket numbers reset on End of Day.
      await q.query('UPDATE devices SET next_ticket_number = 1 WHERE id = $1', [deviceId]);
      await this.audit.log(ctx, { action: 'till.close', entity: 'end_of_day', entityId: eod.id, after: { variance, countedCash } }, q);
      return row;
    });
    return toApi(closed);
  }

  async list(ctx: AuthContext, f: { deviceId?: string; locationId?: string; from?: string; to?: string }) {
    const params: unknown[] = [ctx.businessId];
    let sql = `SELECT e.*, d.name AS device_name, l.name AS location_name, so.name AS opening_staff_name, sc.name AS closing_staff_name
                 FROM end_of_days e JOIN devices d ON d.id = e.device_id JOIN locations l ON l.id = e.location_id
                 LEFT JOIN staff so ON so.id = e.opening_staff_id LEFT JOIN staff sc ON sc.id = e.closing_staff_id WHERE e.business_id = $1`;
    if (isUuid(f.deviceId)) {
      params.push(f.deviceId);
      sql += ' AND e.device_id = $' + params.length;
    }
    if (isUuid(f.locationId)) {
      params.push(f.locationId);
      sql += ' AND e.location_id = $' + params.length;
    }
    if (f.from) {
      params.push(f.from);
      sql += ' AND e.start_time >= $' + params.length;
    }
    if (f.to) {
      params.push(f.to);
      sql += ' AND e.start_time < $' + params.length;
    }
    sql += ' ORDER BY e.start_time DESC LIMIT 500';
    return (await this.db.query(sql, params)).map((r) => toApi(r));
  }

  async get(ctx: AuthContext, id: string) {
    if (!isUuid(id)) throw new NotFoundException('end of day not found');
    const [e] = await this.db.query('SELECT * FROM end_of_days WHERE id = $1 AND business_id = $2', [id, ctx.businessId]);
    if (!e) throw new NotFoundException('end of day not found');
    const out = toApi(e);
    if (e.status === 'open') out.report = await this.buildReport(ctx, e);
    return out;
  }

  async movements(ctx: AuthContext, kind: 'float_adjust' | 'petty_cash' | 'no_sale' | 'lottery_payout', f: { from?: string; to?: string; locationId?: string }) {
    const params: unknown[] = [ctx.businessId, kind];
    let sql = `SELECT m.*, s.name AS staff_name, d.name AS device_name FROM cash_movements m LEFT JOIN staff s ON s.id = m.staff_id JOIN devices d ON d.id = m.device_id
                WHERE m.business_id = $1 AND m.kind = $2`;
    if (f.from) {
      params.push(f.from);
      sql += ' AND m.created_at >= $' + params.length;
    }
    if (f.to) {
      params.push(f.to);
      sql += ' AND m.created_at < $' + params.length;
    }
    if (isUuid(f.locationId)) {
      params.push(f.locationId);
      sql += ' AND m.location_id = $' + params.length;
    }
    sql += ' ORDER BY m.created_at DESC LIMIT 1000';
    return (await this.db.query(sql, params)).map((r) => toApi(r));
  }
}

@Controller('v1/end-of-day')
export class EndOfDayActionsController {
  constructor(private readonly cash: CashService) {}

  @Get(':deviceId/current')
  current(@Ctx() ctx: AuthContext, @Param('deviceId') deviceId: string) {
    return this.cash.current(ctx, deviceId);
  }

  @Post(':deviceId/open')
  @AllowTokens('staff')
  open(@Ctx() ctx: AuthContext, @Param('deviceId') deviceId: string, @Body() body: { float: number }) {
    return this.cash.open(ctx, deviceId, body);
  }

  @Post(':deviceId/float-adjust')
  @AllowTokens('staff')
  floatAdjust(@Ctx() ctx: AuthContext, @Param('deviceId') deviceId: string, @Body() body: { amount: number; reasonId?: string; note?: string }) {
    return this.cash.floatAdjust(ctx, deviceId, body);
  }

  @Post(':deviceId/petty-cash')
  @AllowTokens('staff')
  pettyCash(@Ctx() ctx: AuthContext, @Param('deviceId') deviceId: string, @Body() body: { amount: number; reasonId?: string; note?: string }) {
    return this.cash.pettyCash(ctx, deviceId, body);
  }

  @Post(':deviceId/lottery-payout')
  @AllowTokens('staff')
  lotteryPayout(@Ctx() ctx: AuthContext, @Param('deviceId') deviceId: string, @Body() body: { amount: number; ticket?: string; note?: string }) {
    return this.cash.lotteryPayout(ctx, deviceId, body);
  }

  @Post(':deviceId/no-sale')
  @AllowTokens('staff')
  noSale(@Ctx() ctx: AuthContext, @Param('deviceId') deviceId: string, @Body() body: { reasonId?: string; note?: string }) {
    return this.cash.noSale(ctx, deviceId, body);
  }

  @Get(':deviceId/summary')
  summary(@Ctx() ctx: AuthContext, @Param('deviceId') deviceId: string) {
    return this.cash.summary(ctx, deviceId);
  }

  @Post(':deviceId/close')
  @HttpCode(200)
  @AllowTokens('staff')
  close(@Ctx() ctx: AuthContext, @Param('deviceId') deviceId: string, @Body() body: { counted: Record<string, number>; notes?: string }) {
    return this.cash.close(ctx, deviceId, body);
  }
}

@Controller('v1/EndOfDay')
export class EndOfDayController {
  constructor(private readonly cash: CashService) {}

  @Get()
  list(@Ctx() ctx: AuthContext, @Query() q: Record<string, string>) {
    return this.cash.list(ctx, q);
  }

  @Get(':id')
  get(@Ctx() ctx: AuthContext, @Param('id') id: string) {
    return this.cash.get(ctx, id);
  }
}

@Module({ controllers: [EndOfDayActionsController, EndOfDayController], providers: [CashService], exports: [CashService] })
export class CashModule {}
