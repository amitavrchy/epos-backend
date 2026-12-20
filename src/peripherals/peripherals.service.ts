import { BadRequestException, Injectable } from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { isUuid } from '../common/entity.js';

export type PeripheralType =
  | 'scanner'
  | 'receipt-printer'
  | 'kitchen-printer'
  | 'label-printer'
  | 'cash-drawer'
  | 'scale'
  | 'customer-display'
  | 'pole-display'
  | 'kitchen-display'
  | 'payment-terminal';

const TYPES: PeripheralType[] = ['scanner', 'receipt-printer', 'kitchen-printer', 'label-printer', 'cash-drawer', 'scale', 'customer-display', 'pole-display', 'kitchen-display', 'payment-terminal'];

/** Mirrors the device model used by epos-device-integration. */
export interface PeripheralConfig {
  id: string;
  name: string;
  type: PeripheralType;
  driver?: string;
  enabled?: boolean;
  connection: { kind: string; host?: string; port?: number; path?: string; printerId?: string; [key: string]: unknown };
  settings?: Record<string, unknown>;
  locationId?: string;
  tillId?: string;
}

/**
 * Peripheral configuration per location/till, stored in PostgreSQL (table peripherals) and scoped by business.
 * The till's local device bridge can pull this configuration and apply it via PUT /api/config.
 */
@Injectable()
export class PeripheralsService {
  constructor(private readonly db: DatabaseService) {}

  async list(ctx: AuthContext, filter: { locationId?: string; tillId?: string } = {}): Promise<PeripheralConfig[]> {
    const rows = await this.db.query('SELECT config FROM peripherals WHERE business_id = $1 ORDER BY id', [ctx.businessId]);
    return rows
      .map((r) => r.config as PeripheralConfig)
      .filter((p) => (!filter.locationId || p.locationId === filter.locationId) && (!filter.tillId || p.tillId === filter.tillId));
  }

  async get(ctx: AuthContext, id: string): Promise<PeripheralConfig | undefined> {
    const row = await this.db.one('SELECT config FROM peripherals WHERE business_id = $1 AND id = $2', [ctx.businessId, id]);
    return row?.config as PeripheralConfig | undefined;
  }

  async save(ctx: AuthContext, input: PeripheralConfig): Promise<PeripheralConfig> {
    if (!input?.id || !/^[\w.-]{1,80}$/.test(input.id)) throw new BadRequestException('id must be 1-80 characters (letters, digits, . _ -)');
    if (!input.name || typeof input.name !== 'string') throw new BadRequestException('name is required');
    if (!TYPES.includes(input.type)) throw new BadRequestException('type must be one of ' + TYPES.join(', '));
    if (!input.connection || typeof input.connection.kind !== 'string') throw new BadRequestException('connection.kind is required');
    const saved: PeripheralConfig = { ...input, enabled: input.enabled ?? true, settings: input.settings ?? {} };
    await this.db.query(
      `INSERT INTO peripherals (id, business_id, location_id, device_id, config) VALUES ($1,$2,$3,$4,$5::text::jsonb)
       ON CONFLICT (business_id, id) DO UPDATE SET location_id = EXCLUDED.location_id, device_id = EXCLUDED.device_id, config = EXCLUDED.config, updated_at = now()`,
      [saved.id, ctx.businessId, isUuid(saved.locationId) ? saved.locationId : null, isUuid(saved.tillId) ? saved.tillId : null, JSON.stringify(saved)],
    );
    return saved;
  }

  async remove(ctx: AuthContext, id: string): Promise<boolean> {
    const rows = await this.db.query('DELETE FROM peripherals WHERE business_id = $1 AND id = $2 RETURNING id', [ctx.businessId, id]);
    return rows.length > 0;
  }
}
