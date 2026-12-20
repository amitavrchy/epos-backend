import { Global, Injectable, Module } from '@nestjs/common';
import { DatabaseService, type Queryable } from '../database/database.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { toApi } from '../common/entity.js';

export interface AuditEntry {
  action: string;
  entity: string;
  entityId?: string;
  reason?: string | null;
  before?: unknown;
  after?: unknown;
}

/**
 * Append-only audit trail (BL083): voids, deletes, discounts, refunds, no-sales, price overrides,
 * stock adjustments and settings changes are written with staff/user, device, time and reason.
 */
@Injectable()
export class AuditService {
  constructor(private readonly db: DatabaseService) {}

  async log(ctx: AuthContext, e: AuditEntry, q: Queryable = this.db): Promise<void> {
    await q.query(
      `INSERT INTO audit_logs (business_id, staff_id, user_id, device_id, action, entity, entity_id, reason, before, after)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::text::jsonb,$10::text::jsonb)`,
      [
        ctx.businessId,
        ctx.staffId ?? null,
        ctx.userId ?? null,
        ctx.deviceId ?? null,
        e.action,
        e.entity,
        e.entityId ?? null,
        e.reason ?? null,
        e.before === undefined ? null : JSON.stringify(e.before),
        e.after === undefined ? null : JSON.stringify(e.after),
      ],
    );
    if(['transaction','customer','product','category'].includes(e.entity)){
      await q.query('INSERT INTO webhook_queue(business_id,hook_id,entity,action,entity_id) SELECT business_id,id,entity,$3,$4 FROM webhooks WHERE business_id=$1 AND entity=$2 AND enabled',[ctx.businessId,e.entity,e.action,e.entityId??null]);
    }
  }

  async list(ctx: AuthContext, filter: { action?: string; from?: string; to?: string; limit?: number }) {
    const params: unknown[] = [ctx.businessId];
    let sql = 'SELECT a.*, s.name AS staff_name FROM audit_logs a LEFT JOIN staff s ON s.id = a.staff_id WHERE a.business_id = $1';
    if (filter.action) {
      // 'age.*' style filters match an action prefix.
      const prefix = filter.action.endsWith('.*');
      params.push(prefix ? filter.action.slice(0, -1) + '%' : filter.action);
      sql += (prefix ? ' AND a.action LIKE $' : ' AND a.action = $') + params.length;
    }
    if (filter.from) {
      params.push(filter.from);
      sql += ' AND a.created_at >= $' + params.length;
    }
    if (filter.to) {
      params.push(filter.to);
      sql += ' AND a.created_at < $' + params.length;
    }
    sql += ' ORDER BY a.created_at DESC LIMIT ' + Math.min(Math.max(1, filter.limit ?? 200), 1000);
    return (await this.db.query(sql, params)).map((r) => toApi(r));
  }
}

@Global()
@Module({ providers: [AuditService], exports: [AuditService] })
export class AuditModule {}
