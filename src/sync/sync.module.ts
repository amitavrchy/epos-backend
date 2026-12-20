import { BadRequestException, Body, ConflictException, Controller, Get, HttpCode, Module, Post, Put } from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';
import { RequirePermission, AllowTokens, type AuthContext, Ctx } from '../auth/auth-context.js';
import { toApi } from '../common/entity.js';
import { loadPricingRules } from '../sales/sales.service.js';
import { loadTillCatalogue } from '../catalogue/catalogue.module.js';
import { SalesModule } from '../sales/sales.module.js';
import { SalesService, type DraftInput, type PayInput } from '../sales/sales.service.js';

export interface OfflineTransaction extends DraftInput {
  clientRef: string;
  tenders: PayInput[];
}

/**
 * Cloud sync (F142, BL077, BL086): the till pulls catalogue and settings, and pushes transactions queued
 * while offline. Pushes are idempotent by clientRef and per-tender idempotency keys.
 */
@Controller('v1/sync')
export class SyncController {
  constructor(
    private readonly db: DatabaseService,
    private readonly sales: SalesService,
  ) {}

  @Get('pull')
  @AllowTokens('device', 'staff')
  async pull(@Ctx() ctx: AuthContext) {
    const b = ctx.businessId;
    const [company, location, device, catalogue, tenderTypes, refundReasons, discountReasons, cashReasons, channels, printers, staff, unavailable, notePresets, serviceStages, courses] = await Promise.all([
      this.db.one('SELECT * FROM businesses WHERE id = $1', [b]),
      this.db.one('SELECT * FROM locations WHERE id = $1 AND business_id = $2', [ctx.locationId, b]),
      this.db.one('SELECT * FROM devices WHERE id = $1 AND business_id = $2', [ctx.deviceId, b]),
      loadTillCatalogue(this.db, b, ctx.locationId),
      this.db.query('SELECT * FROM tender_types WHERE business_id = $1 AND is_enabled ORDER BY till_order, name', [b]),
      this.db.query('SELECT * FROM refund_reasons WHERE business_id = $1 AND NOT is_deleted ORDER BY name', [b]),
      this.db.query('SELECT * FROM discount_reasons WHERE business_id = $1 AND NOT is_deleted ORDER BY name', [b]),
      this.db.query('SELECT * FROM cash_reasons WHERE business_id = $1 AND NOT is_deleted ORDER BY kind, name', [b]),
      this.db.query('SELECT * FROM order_channels WHERE business_id = $1 ORDER BY name', [b]),
      this.db.query('SELECT * FROM printers WHERE business_id = $1 AND location_id = $2 AND is_enabled ORDER BY name', [b, ctx.locationId]),
      this.db.query(
        'SELECT id, name FROM staff WHERE business_id = $1 AND is_active AND (show_at_all_locations OR main_location_id = $2 OR $2 = ANY(location_ids)) ORDER BY name',
        [b, ctx.locationId],
      ),
      this.db.query('SELECT product_id FROM product_unavailable WHERE business_id = $1 AND location_id = $2', [b, ctx.locationId]),
      this.db.query('SELECT * FROM note_presets WHERE business_id = $1 ORDER BY sort_position, name', [b]),
      this.db.query('SELECT * FROM service_stages WHERE business_id = $1 AND (location_id IS NULL OR location_id = $2) ORDER BY sort_position, name', [b, ctx.locationId]),
      this.db.query('SELECT * FROM courses WHERE business_id = $1 ORDER BY course_number, name', [b]),
    ]);
    await this.db.query('UPDATE devices SET last_sync_at = now() WHERE id = $1', [ctx.deviceId]);
    const { plan: _p, status: _s, ...companyRest } = toApi(company);
    const { boundFingerprint: _f, ...deviceRest } = toApi(device);
    return {
      clockTypes:await this.db.query('SELECT id,name,multiplier FROM clocking_types WHERE business_id=$1 ORDER BY name',[b]),
      serverTime: new Date().toISOString(),
      company: {...companyRest,receiptSettings:{...companyRest.receiptSettings,...(location?.receipt_footer?{footerMessage:location.receipt_footer}:{})}},
      location: toApi(location),
      device: deviceRest,
      ...catalogue,
      tenderTypes: tenderTypes.map((r) => toApi(r)),
      refundReasons: refundReasons.map((r) => toApi(r)),
      discountReasons: discountReasons.map((r) => toApi(r)),
      cashReasons: cashReasons.map((r) => toApi(r)),
      orderChannels: channels.map((r) => toApi(r)),
      printers: printers.map((r) => toApi(r)),
      staff: staff.map((r) => toApi(r)),
      unavailableProductIds: unavailable.map((r) => r.product_id as string),
      notePresets: notePresets.map((r) => toApi(r)),
      serviceStages: serviceStages.map((r) => toApi(r)),
      courses: courses.map((r) => toApi(r)),
      // Promotions and price bands for offline pricing parity (F021-F025).
      ...(await loadPricingRules(this.db, b,ctx.locationId)),
    };
  }

  @Put('settings')
  @AllowTokens('staff')
  @RequirePermission('canAccessTillAdminOptions','isAdminOnTill')
  async settings(@Ctx() ctx:AuthContext,@Body() body:Record<string,unknown>){
    const ids=['receiptPrinterId','drawerId','terminalId','customerDisplayId','scaleId','poleId'];
    const flags=['autoPrintReceipt','darkDisplay','clock24','displayEnabled','poleEnabled','tipScreen','receiptScreen','eodTotals','eodCash','eodTenders'];
    for(const [k,v] of Object.entries(body??{})){
      if(ids.includes(k)?typeof v!=='string'||!/^[a-z0-9_-]{1,100}$/i.test(v):!flags.includes(k)||typeof v!=='boolean')throw new BadRequestException('Invalid setting '+k);
    }
    const [device]=await this.db.query('UPDATE devices SET till_settings=till_settings || $1::text::jsonb WHERE id=$2 AND business_id=$3 RETURNING till_settings',[JSON.stringify(body),ctx.deviceId,ctx.businessId]);
    return device.till_settings;
  }

  @Post('push')
  @HttpCode(200)
  @AllowTokens('staff')
  async push(@Ctx() ctx: AuthContext, @Body() body: { transactions: OfflineTransaction[] }) {
    if (!Array.isArray(body?.transactions)) throw new BadRequestException('transactions must be an array');
    if (body.transactions.length > 200) throw new BadRequestException('push at most 200 transactions at a time');
    const results: Array<{ clientRef: string; status: 'synced' | 'duplicate' | 'error'; id?: string; error?: string }> = [];
    for (const t of body.transactions) {
      if (!t?.clientRef || typeof t.clientRef !== 'string') {
        results.push({ clientRef: String(t?.clientRef ?? ''), status: 'error', error: 'clientRef is required' });
        continue;
      }
      try {
        const saved = await this.sales.saveDraft(ctx, { ...t, action: t.action ?? 'save' });
        for (const [i, tender] of (t.tenders ?? []).entries()) {
          await this.sales.pay(ctx, saved.id, { ...tender, idempotencyKey: tender.idempotencyKey ?? t.clientRef + ':' + i });
        }
        results.push({ clientRef: t.clientRef, status: 'synced', id: saved.id });
      } catch (err) {
        const e = err as { response?: { code?: string; id?: string }; message?: string };
        if (err instanceof ConflictException && e.response?.code === 'DUPLICATE_CLIENT_REF') {
          // Already created: make sure its tenders are applied (idempotent) then report duplicate.
          const id = e.response.id!;
          try {
            for (const [i, tender] of (t.tenders ?? []).entries()) await this.sales.pay(ctx, id, { ...tender, idempotencyKey: tender.idempotencyKey ?? t.clientRef + ':' + i });
          } catch {
            /* already completed */
          }
          results.push({ clientRef: t.clientRef, status: 'duplicate', id });
        } else {
          results.push({ clientRef: t.clientRef, status: 'error', error: e.message ?? 'failed' });
        }
      }
    }
    return { results };
  }
}

@Controller('v1/ScheduleCloudSync')
export class ScheduleSyncController {
  /** Back Office "sync now": tills sync on open, every few minutes and on demand (cloud sync cannot be disabled, BL077). */
  @Post()
  @HttpCode(200)
  schedule() {
    return { scheduled: true, at: new Date().toISOString() };
  }
}

@Module({ imports: [SalesModule], controllers: [SyncController, ScheduleSyncController] })
export class SyncModule {}
