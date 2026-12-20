import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';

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
 * Stores peripheral configuration per location/till.
 * Currently kept in memory; move to PostgreSQL (table peripherals) when persistence is added.
 * The till's local device bridge can pull this configuration and apply it via PUT /api/config.
 */
@Injectable()
export class PeripheralsService {
  private items = new Map<string, PeripheralConfig>();

  list(filter: { locationId?: string; tillId?: string } = {}): PeripheralConfig[] {
    return [...this.items.values()].filter(
      (p) => (!filter.locationId || p.locationId === filter.locationId) && (!filter.tillId || p.tillId === filter.tillId),
    );
  }

  get(id: string): PeripheralConfig | undefined {
    return this.items.get(id);
  }

  save(input: PeripheralConfig): PeripheralConfig {
    const id = input.id || randomUUID();
    const saved = { ...input, id, enabled: input.enabled ?? true, settings: input.settings ?? {} };
    this.items.set(id, saved);
    return saved;
  }

  remove(id: string): boolean {
    return this.items.delete(id);
  }
}
