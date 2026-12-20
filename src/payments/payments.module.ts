import { BadRequestException, Body, Controller, ForbiddenException, Get, HttpCode, Module, Post } from '@nestjs/common';
import { AllowTokens, Ctx, RequirePermission, type AuthContext } from '../auth/auth-context.js';
import { AuditService } from '../audit/audit.service.js';
import { DatabaseService } from '../database/database.service.js';
import { toApi } from '../common/entity.js';

interface OfflineResult {
  queueId: string;
  status: string;
  providerRef?: string;
}

@Controller('v1/payments')
export class PaymentsController {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  /**
   * F055 store and forward: the till reports what happened when the terminal synced its offline queue.
   * Each queued card tender (provider 'queued-offline', provider_ref = bridge queue id) is resolved once.
   * The sale stays completed either way; a declined payment is the merchant's loss and shows on the
   * offline payments report.
   */
  @Post('offline-results')
  @HttpCode(200)
  @AllowTokens('staff', 'device', 'user')
  async offlineResults(@Ctx() ctx: AuthContext, @Body() body: { results?: OfflineResult[] }) {
    if (!Array.isArray(body?.results) || body.results.length === 0 || body.results.length > 100) throw new BadRequestException('results (1-100) are required');
    const out: Array<{ queueId: string; status: string; updated: boolean }> = [];
    for (const r of body.results) {
      const status = r?.status === 'synced' || r?.status === 'approved' ? 'approved' : r?.status === 'declined' || r?.status === 'failed' ? 'declined' : null;
      if (!r?.queueId || typeof r.queueId !== 'string' || !status) throw new BadRequestException('each result needs queueId and status approved|synced|declined|failed');
      const [row] = await this.db.query(
        `UPDATE tenders SET offline_status = $3, offline_resolved_at = now(), provider_ref = coalesce($4, provider_ref)
          WHERE business_id = $1 AND provider = 'queued-offline' AND provider_ref = $2 AND offline_status = 'pending' RETURNING id, transaction_id, amount`,
        [ctx.businessId, r.queueId, status, status === 'approved' && r.providerRef ? String(r.providerRef).slice(0, 120) : null],
      );
      if (row) await this.audit.log(ctx, { action: 'payment.offline.' + status, entity: 'transaction', entityId: row.transaction_id, after: { tenderId: row.id, amount: row.amount } });
      out.push({ queueId: r.queueId, status, updated: !!row });
    }
    return { results: out };
  }

  @Get('setup')
  @RequirePermission('canAccessBackOffice')
  async setup(@Ctx() ctx: AuthContext) {
    const [b] = await this.db.query('SELECT payments_mode, payout_schedule, payout_account_last4, currency FROM businesses WHERE id = $1', [ctx.businessId]);
    const tenders = await this.db.query("SELECT id, name, classification, is_integrated, standalone, is_enabled FROM tender_types WHERE business_id = $1 AND classification = 'card' ORDER BY till_order", [ctx.businessId]);
    return { ...toApi(b), tenders: tenders.map((t) => toApi(t)) };
  }

  /**
   * F060 Payments Lite: a lightweight setup with no terminal pairing. Card payments are taken on a standalone card
   * machine and recorded with the Standalone Payments tender; integrated tenders are disabled so staff are not
   * offered a terminal that is not paired. Switching back to full re-enables integrated card tenders.
   */
  @Post('setup')
  @HttpCode(200)
  @RequirePermission('canAccessBackOffice')
  async configure(@Ctx() ctx: AuthContext, @Body() body: { mode?: string }) {
    if (!ctx.isOwner) throw new ForbiddenException('Only the account owner can change the payments setup');
    if (body?.mode !== 'lite' && body?.mode !== 'full') throw new BadRequestException('mode must be lite or full');
    await this.db.tx(async (q) => {
      if (body.mode === 'lite') {
        const [existing] = await q.query("SELECT id FROM tender_types WHERE business_id = $1 AND standalone ORDER BY till_order LIMIT 1", [ctx.businessId]);
        if (existing) await q.query('UPDATE tender_types SET is_enabled = true WHERE id = $1', [existing.id]);
        else
          await q.query(
            `INSERT INTO tender_types (business_id, name, description, colour, till_order, classification, is_integrated, standalone, show_in_other_tenders)
             VALUES ($1, 'Standalone Payments', 'Card machine in standalone mode', '#5B6B7A', 5, 'card', false, true, true)`,
            [ctx.businessId],
          );
        await q.query("UPDATE tender_types SET is_enabled = false WHERE business_id = $1 AND classification = 'card' AND is_integrated", [ctx.businessId]);
      } else {
        await q.query("UPDATE tender_types SET is_enabled = true WHERE business_id = $1 AND classification = 'card' AND is_integrated", [ctx.businessId]);
      }
      await q.query('UPDATE businesses SET payments_mode = $2 WHERE id = $1', [ctx.businessId, body.mode]);
      await this.audit.log(ctx, { action: 'payments.setup', entity: 'company', entityId: ctx.businessId, after: { mode: body.mode } }, q);
    });
    return this.setup(ctx);
  }
}

@Module({ controllers: [PaymentsController] })
export class PaymentsModule {}
