import { BadRequestException } from '@nestjs/common';
import type { Queryable } from '../database/database.service.js';

export type StockReason = 'sale' | 'refund' | 'adjustment' | 'stock_take' | 'transfer' | 'purchase_order' | 'void';

export interface StockChange {
  businessId: string;
  productId: string;
  locationId: string;
  qtyChange: number;
  reason: StockReason;
  note?: string | null;
  costPrice?: number | null;
  refType?: string;
  refId?: string;
  staffId?: string | null;
  userId?: string | null;
  /** Set absolute stock instead of applying a delta (stock take 'Set'). */
  setTo?: number;
}

/**
 * Applies a stock change as a ledger event (BL088) and updates the per-location level (F089).
 * Negative stock is allowed (BL089 proposal) and surfaces as a warning in reports.
 */
export async function applyStockChange(q: Queryable, c: StockChange): Promise<{ stockAfter: number; qtyChange: number }> {
  // Master products (F078, BL039): a child's sales and refunds move the master's stock; stock is only added to the master.
  const [prod] = await q.query('SELECT master_product_id, master_quantity, name FROM products WHERE id = $1', [c.productId]);
  if (prod?.master_product_id) {
    if (!['sale', 'refund', 'void'].includes(c.reason) || c.setTo !== undefined) {
      throw new BadRequestException(prod.name + ' takes its stock from a master product; adjust the master product instead');
    }
    return applyStockChange(q, {
      ...c,
      productId: prod.master_product_id,
      qtyChange: round3(c.qtyChange * Number(prod.master_quantity ?? 1)),
      note: [c.note, 'via ' + prod.name].filter(Boolean).join(' · '),
    });
  }
  await q.query(
    `INSERT INTO product_stock (business_id, product_id, location_id, current_stock) VALUES ($1,$2,$3,0)
     ON CONFLICT (product_id, location_id) DO NOTHING`,
    [c.businessId, c.productId, c.locationId],
  );
  const [cur] = await q.query('SELECT current_stock FROM product_stock WHERE product_id = $1 AND location_id = $2 FOR UPDATE', [c.productId, c.locationId]);
  const before = Number(cur.current_stock);
  const after = c.setTo !== undefined ? c.setTo : round3(before + c.qtyChange);
  const delta = round3(after - before);
  await q.query('UPDATE product_stock SET current_stock = $1, updated_at = now() WHERE product_id = $2 AND location_id = $3', [after, c.productId, c.locationId]);
  await q.query(
    `INSERT INTO stock_events (business_id, product_id, location_id, qty_change, stock_after, reason, note, cost_price, ref_type, ref_id, staff_id, user_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [c.businessId, c.productId, c.locationId, delta, after, c.reason, c.note ?? null, c.costPrice ?? null, c.refType ?? null, c.refId ?? null, c.staffId ?? null, c.userId ?? null],
  );
  return { stockAfter: after, qtyChange: delta };
}

export const round3 = (n: number) => Math.round(n * 1000) / 1000;
