import {StockDocuments} from './documents.js';
import { BadRequestException, Body, ConflictException, Controller, Get, HttpCode, Injectable, Module, NotFoundException, Param, Post, Put, Query } from '@nestjs/common';
import { DatabaseService, type Queryable, type Row } from '../database/database.service.js';
import { AuditService } from '../audit/audit.service.js';
import { type AuthContext, Ctx, RequirePermission, assertPermission, hasPermission } from '../auth/auth-context.js';
import { isUuid, toApi } from '../common/entity.js';
import { applyStockChange } from './stock.js';

const wholeOk = (productType: string, qty: number) => productType !== 'standard' || Number.isInteger(qty);

@Injectable()
export class InventoryService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  private async location(ctx: AuthContext, locationId: string | undefined, q: Queryable = this.db) {
    const id = locationId ?? ctx.locationId;
    if (!isUuid(id)) {
      const [def] = await q.query('SELECT * FROM locations WHERE business_id = $1 ORDER BY is_default DESC, created_at LIMIT 1', [ctx.businessId]);
      if (!def) throw new BadRequestException('locationId is required');
      return def;
    }
    const [l] = await q.query('SELECT * FROM locations WHERE id = $1 AND business_id = $2', [id, ctx.businessId]);
    if (!l) throw new NotFoundException('location not found');
    return l;
  }

  /** Stock levels per location with min/max and low-stock flag (F089). */
  async levels(ctx: AuthContext, f: { locationId?: string; search?: string; categoryId?: string; supplierId?: string; lowOnly?: string }) {
    const loc = await this.location(ctx, f.locationId);
    const params: unknown[] = [ctx.businessId, loc.id];
    let sql = `SELECT p.id AS product_id, p.name, p.barcode, p.sku, p.product_type, p.cost_price, p.category_id, c.name AS category_name, p.supplier_id, s.name AS supplier_name,
                      coalesce(ps.current_stock, 0) AS current_stock, ps.min_stock, ps.max_stock, coalesce(ps.alerts, false) AS alerts, ps.updated_at
                 FROM products p LEFT JOIN product_stock ps ON ps.product_id = p.id AND ps.location_id = $2
                 LEFT JOIN categories c ON c.id = p.category_id LEFT JOIN suppliers s ON s.id = p.supplier_id
                WHERE p.business_id = $1 AND NOT p.is_archived AND p.track_stock AND p.master_product_id IS NULL`;
    if (f.search) {
      params.push('%' + f.search.toLowerCase() + '%');
      sql += ` AND (lower(p.name) LIKE $${params.length} OR lower(coalesce(p.barcode,'')) LIKE $${params.length} OR lower(coalesce(p.sku,'')) LIKE $${params.length})`;
    }
    if (isUuid(f.categoryId)) {
      params.push(f.categoryId);
      sql += ' AND p.category_id = $' + params.length;
    }
    if (isUuid(f.supplierId)) {
      params.push(f.supplierId);
      sql += ' AND p.supplier_id = $' + params.length;
    }
    if (f.lowOnly === 'true') sql += ' AND ps.min_stock IS NOT NULL AND coalesce(ps.current_stock, 0) <= ps.min_stock';
    sql += ' ORDER BY p.name LIMIT 2000';
    const rows = await this.db.query(sql, params);
    return {
      location: { id: loc.id, name: loc.name },
      items: rows.map((r) => ({
        ...toApi(r),
        currentStock: Number(r.current_stock),
        isLow: r.min_stock !== null && Number(r.current_stock) <= r.min_stock,
        isNegative: Number(r.current_stock) < 0,
        stockValue: Math.round(Number(r.current_stock) * r.cost_price),
      })),
    };
  }

  async product(ctx: AuthContext, productId: string) {
    if (!isUuid(productId)) throw new NotFoundException('product not found');
    const [p] = await this.db.query('SELECT id, name, product_type, track_stock FROM products WHERE id = $1 AND business_id = $2', [productId, ctx.businessId]);
    if (!p) throw new NotFoundException('product not found');
    const stock = await this.db.query(
      `SELECT l.id AS location_id, l.name AS location_name, coalesce(ps.current_stock, 0) AS current_stock, ps.min_stock, ps.max_stock, coalesce(ps.alerts,false) AS alerts
         FROM locations l LEFT JOIN product_stock ps ON ps.location_id = l.id AND ps.product_id = $2 WHERE l.business_id = $1 ORDER BY l.name`,
      [ctx.businessId, productId],
    );
    const events = await this.events(ctx, { productId, limit: '50' });
    return { product: toApi(p), stock: stock.map((s) => ({ ...toApi(s), currentStock: Number(s.current_stock) })), events };
  }

  /** Adjust Stock (F090): add/remove or set, optional reason, cost and min/max. Admin only. */
  async adjust(
    ctx: AuthContext,
    productId: string,
    body: { locationId?: string; mode?: 'add' | 'set'; quantity?: number; reason?: string; costPrice?: number; minStock?: number | null; maxStock?: number | null; alerts?: boolean },
  ) {
    if (!hasPermission(ctx, 'canAdjustStock')) assertPermission(ctx, 'isAdminOnTill', 'adjust stock');
    if (!isUuid(productId)) throw new NotFoundException('product not found');
    return this.db.tx(async (q) => {
      const [p] = await q.query('SELECT * FROM products WHERE id = $1 AND business_id = $2', [productId, ctx.businessId]);
      if (!p) throw new NotFoundException('product not found');
      const loc = await this.location(ctx, body?.locationId, q);
      const mode = body?.mode ?? 'add';
      if (!['add', 'set'].includes(mode)) throw new BadRequestException('mode must be add or set');
      let result: { stockAfter: number; qtyChange: number } | undefined;
      if (body?.quantity !== undefined) {
        const qty = body.quantity;
        if (typeof qty !== 'number' || !Number.isFinite(qty)) throw new BadRequestException('quantity must be a number');
        if (!wholeOk(p.product_type, qty)) throw new BadRequestException('stock quantities must be whole numbers for standard products'); // BL046
        if (mode === 'add' && qty === 0) throw new BadRequestException('quantity must not be zero');
        if (body.costPrice !== undefined && (!Number.isInteger(body.costPrice) || body.costPrice < 0)) throw new BadRequestException('costPrice must be a non-negative integer');
        result = await applyStockChange(q, {
          businessId: ctx.businessId,
          productId,
          locationId: loc.id,
          qtyChange: mode === 'add' ? qty : 0,
          setTo: mode === 'set' ? qty : undefined,
          reason: 'adjustment',
          note: body.reason ?? null,
          costPrice: body.costPrice ?? null,
          staffId: ctx.staffId ?? null,
          userId: ctx.userId ?? null,
        });
        if (body.costPrice !== undefined) await q.query('UPDATE products SET cost_price = $1, updated_at = now() WHERE id = $2', [body.costPrice, productId]);
      }
      const sets: string[] = [];
      const vals: unknown[] = [];
      for (const [k, col] of [
        ['minStock', 'min_stock'],
        ['maxStock', 'max_stock'],
      ] as const) {
        const v = body?.[k];
        if (v === undefined) continue;
        if (v !== null && (!Number.isInteger(v) || v < 0)) throw new BadRequestException(k + ' must be a non-negative integer');
        vals.push(v);
        sets.push(col + ' = $' + (vals.length + 2));
      }
      if (body?.alerts !== undefined) {
        vals.push(!!body.alerts);
        sets.push('alerts = $' + (vals.length + 2));
      }
      if (sets.length) {
        await q.query('INSERT INTO product_stock (business_id, product_id, location_id) VALUES ($1,$2,$3) ON CONFLICT (product_id, location_id) DO NOTHING', [ctx.businessId, productId, loc.id]);
        await q.query('UPDATE product_stock SET ' + sets.join(', ') + ' WHERE product_id = $1 AND location_id = $2', [productId, loc.id, ...vals]);
      }
      await this.audit.log(ctx, { action: 'stock.adjust', entity: 'product', entityId: productId, reason: body?.reason ?? null, after: { locationId: loc.id, mode, quantity: body?.quantity, ...result } }, q);
      const [ps] = await q.query('SELECT * FROM product_stock WHERE product_id = $1 AND location_id = $2', [productId, loc.id]);
      return { ...toApi(ps), currentStock: Number(ps?.current_stock ?? 0) };
    });
  }

  async events(ctx: AuthContext, f: { productId?: string; locationId?: string; reason?: string; from?: string; to?: string; limit?: string }) {
    const params: unknown[] = [ctx.businessId];
    let sql = `SELECT e.*, p.name AS product_name, l.name AS location_name, s.name AS staff_name FROM stock_events e JOIN products p ON p.id = e.product_id
                 JOIN locations l ON l.id = e.location_id LEFT JOIN staff s ON s.id = e.staff_id WHERE e.business_id = $1`;
    const add = (cond: string, v: unknown) => {
      params.push(v);
      sql += ' AND ' + cond.replace('?', '$' + params.length);
    };
    if (isUuid(f.productId)) add('e.product_id = ?', f.productId);
    if (isUuid(f.locationId)) add('e.location_id = ?', f.locationId);
    if (f.reason) add('e.reason = ?', f.reason);
    if (f.from) add('e.created_at >= ?', f.from);
    if (f.to) add('e.created_at < ?', f.to);
    sql += ' ORDER BY e.created_at DESC LIMIT ' + Math.min(Math.max(1, Number(f.limit) || 200), 2000);
    return (await this.db.query(sql, params)).map((r) => ({ ...toApi(r), qtyChange: Number(r.qty_change), stockAfter: Number(r.stock_after) }));
  }

  // ------------------------------------------------------------ stock takes (F091, BL048)

  async createStockTake(ctx: AuthContext, body: { locationId?: string; categoryId?: string; supplierId?: string; isWet?: boolean; note?: string }) {
    if (!hasPermission(ctx, 'canStockTake')) assertPermission(ctx, 'canAccessBackOffice', 'run stock takes');
    const filtered = isUuid(body?.categoryId) || isUuid(body?.supplierId) || typeof body?.isWet === 'boolean';
    if (!filtered && !hasPermission(ctx, 'canUnrestrictedStockTake')) throw new BadRequestException('choose a category, supplier or wet/dry list (unrestricted stock take not permitted)');
    return this.db.tx(async (q) => {
      const loc = await this.location(ctx, body?.locationId, q);
      const [open] = await q.query(`SELECT id FROM stock_takes WHERE location_id = $1 AND status = 'open'`, [loc.id]);
      if (open) throw new ConflictException({ code: 'STOCK_TAKE_OPEN', message: 'a stock take is already open for this location', id: open.id });
      const params: unknown[] = [ctx.businessId, loc.id];
      let sql = `SELECT p.id, coalesce(ps.current_stock, 0) AS stock FROM products p LEFT JOIN product_stock ps ON ps.product_id = p.id AND ps.location_id = $2
                  LEFT JOIN categories c ON c.id = p.category_id WHERE p.business_id = $1 AND NOT p.is_archived AND p.track_stock AND p.master_product_id IS NULL`;
      if (isUuid(body?.categoryId)) {
        params.push(body.categoryId);
        sql += ' AND p.category_id = $' + params.length;
      }
      if (isUuid(body?.supplierId)) {
        params.push(body.supplierId);
        sql += ' AND p.supplier_id = $' + params.length;
      }
      if (typeof body?.isWet === 'boolean') {
        params.push(body.isWet);
        sql += ' AND coalesce(c.is_wet, false) = $' + params.length;
      }
      const products = await q.query(sql, params);
      const [{ n }] = await q.query('SELECT count(*)::int + 1 AS n FROM stock_takes WHERE business_id = $1', [ctx.businessId]);
      const [st] = await q.query(
        `INSERT INTO stock_takes (business_id, location_id, reference_number, note, filter, created_by_user_id, created_by_staff_id, device_id)
         VALUES ($1,$2,$3,$4,$5::text::jsonb,$6,$7,$8) RETURNING *`,
        [
          ctx.businessId,
          loc.id,
          'ST' + String(n).padStart(5, '0'),
          body?.note ?? null,
          JSON.stringify({ categoryId: body?.categoryId ?? null, supplierId: body?.supplierId ?? null, isWet: body?.isWet ?? null }),
          ctx.userId ?? null,
          ctx.staffId ?? null,
          ctx.deviceId ?? null,
        ],
      );
      for (const p of products) await q.query('INSERT INTO stock_take_items (stock_take_id, product_id, expected) VALUES ($1,$2,$3)', [st.id, p.id, p.stock]);
      return this.getStockTake(ctx, st.id, q);
    });
  }

  async listStockTakes(ctx: AuthContext, status?: string) {
    const rows = await this.db.query(
      `SELECT st.*, l.name AS location_name, (SELECT count(*)::int FROM stock_take_items i WHERE i.stock_take_id = st.id) AS item_count
         FROM stock_takes st JOIN locations l ON l.id = st.location_id WHERE st.business_id = $1 AND ($2::text IS NULL OR st.status = $2) ORDER BY st.created_at DESC`,
      [ctx.businessId, status ?? null],
    );
    return rows.map((r) => toApi(r));
  }

  async getStockTake(ctx: AuthContext, id: string, q: Queryable = this.db) {
    if (!isUuid(id)) throw new NotFoundException('stock take not found');
    const [st] = await q.query('SELECT st.*, l.name AS location_name FROM stock_takes st JOIN locations l ON l.id = st.location_id WHERE st.id = $1 AND st.business_id = $2', [
      id,
      ctx.businessId,
    ]);
    if (!st) throw new NotFoundException('stock take not found');
    const items = await q.query(
      `SELECT i.*, p.name, p.barcode, p.cost_price, p.product_type FROM stock_take_items i JOIN products p ON p.id = i.product_id WHERE i.stock_take_id = $1 ORDER BY p.name`,
      [id],
    );
    const mapped = items.map((i) => {
      const expected = Number(i.expected);
      const counted = i.counted === null ? null : Number(i.counted);
      return { ...toApi(i), expected, counted, variance: counted === null ? null : counted - expected, varianceValue: counted === null ? null : Math.round((counted - expected) * i.cost_price) };
    });
    return {
      ...toApi(st),
      items: mapped,
      totals: {
        counted: mapped.filter((m) => m.counted !== null).length,
        items: mapped.length,
        varianceValue: mapped.reduce((s, m) => s + (m.varianceValue ?? 0), 0),
      },
    };
  }

  /** Enter counts: mode 'add' (Add To) or 'set' (Set). Lines can be matched by productId or barcode (Quick Scan). */
  async countStockTake(ctx: AuthContext, id: string, body: { items: Array<{ productId?: string; barcode?: string; quantity: number; mode?: 'add' | 'set' }> }) {
    if (!hasPermission(ctx, 'canStockTake')) assertPermission(ctx, 'canAccessBackOffice', 'run stock takes');
    if (!Array.isArray(body?.items) || !body.items.length) throw new BadRequestException('items are required');
    return this.db.tx(async (q) => {
      const [st] = await q.query('SELECT * FROM stock_takes WHERE id = $1 AND business_id = $2 FOR UPDATE', [isUuid(id) ? id : null, ctx.businessId]);
      if (!st) throw new NotFoundException('stock take not found');
      if (st.status !== 'open') throw new ConflictException('stock take is ' + st.status);
      for (const [i, it] of body.items.entries()) {
        if (typeof it.quantity !== 'number' || !Number.isFinite(it.quantity)) throw new BadRequestException('items[' + i + '].quantity must be a number');
        const [row] = await q.query(
          `SELECT i.id, i.counted, p.product_type, p.name FROM stock_take_items i JOIN products p ON p.id = i.product_id
            WHERE i.stock_take_id = $1 AND (p.id = $2 OR ($3::text IS NOT NULL AND p.barcode = $3))`,
          [id, isUuid(it.productId) ? it.productId : null, it.barcode ?? null],
        );
        if (!row) throw new BadRequestException('items[' + i + '] is not on this stock take');
        if (!wholeOk(row.product_type, it.quantity)) throw new BadRequestException(row.name + ': whole numbers only');
        const mode = it.mode ?? 'set';
        const next = mode === 'add' ? Number(row.counted ?? 0) + it.quantity : it.quantity;
        await q.query('UPDATE stock_take_items SET counted = $2 WHERE id = $1', [row.id, next]);
      }
      return this.getStockTake(ctx, id, q);
    });
  }

  /** Completes the stock take: counted lines set stock (uncounted lines are left unchanged). */
  async completeStockTake(ctx: AuthContext, id: string) {
    if (!hasPermission(ctx, 'canStockTake')) assertPermission(ctx, 'canAccessBackOffice', 'run stock takes');
    return this.db.tx(async (q) => {
      const [st] = await q.query('SELECT * FROM stock_takes WHERE id = $1 AND business_id = $2 FOR UPDATE', [isUuid(id) ? id : null, ctx.businessId]);
      if (!st) throw new NotFoundException('stock take not found');
      if (st.status !== 'open') throw new ConflictException('stock take is ' + st.status);
      const items = await q.query('SELECT * FROM stock_take_items WHERE stock_take_id = $1 AND counted IS NOT NULL', [id]);
      for (const it of items) {
        await applyStockChange(q, {
          businessId: ctx.businessId,
          productId: it.product_id,
          locationId: st.location_id,
          qtyChange: 0,
          setTo: Number(it.counted),
          reason: 'stock_take',
          note: st.reference_number,
          refType: 'stock_take',
          refId: st.id,
          staffId: ctx.staffId ?? null,
          userId: ctx.userId ?? null,
        });
      }
      await q.query(`UPDATE stock_takes SET status = 'completed', completed_at = now() WHERE id = $1`, [id]);
      await this.audit.log(ctx, { action: 'stock_take.complete', entity: 'stock_take', entityId: id, after: { counted: items.length } }, q);
      return this.getStockTake(ctx, id, q);
    });
  }

  async cancelStockTake(ctx: AuthContext, id: string) {
    if (!hasPermission(ctx, 'canStockTake')) assertPermission(ctx, 'canAccessBackOffice', 'run stock takes');
    const [row] = await this.db.query(`UPDATE stock_takes SET status = 'cancelled' WHERE id = $1 AND business_id = $2 AND status = 'open' RETURNING id`, [
      isUuid(id) ? id : null,
      ctx.businessId,
    ]);
    if (!row) throw new ConflictException('stock take not found or not open');
    return { id, status: 'cancelled' };
  }
}

@Controller('v1/Inventory')
export class InventoryController {
  constructor(private readonly inv: InventoryService) {}

  @Get('stocks')
  levels(@Ctx() ctx: AuthContext, @Query() q: Record<string, string>) {
    return this.inv.levels(ctx, q);
  }

  @Get(':productId')
  product(@Ctx() ctx: AuthContext, @Param('productId') productId: string) {
    return this.inv.product(ctx, productId);
  }

  @Post(':productId/Update')
  @HttpCode(200)
  adjust(@Ctx() ctx: AuthContext, @Param('productId') productId: string, @Body() body: Row) {
    return this.inv.adjust(ctx, productId, body);
  }
}

@Controller('v1/ProductStockEvent')
export class StockEventController {
  constructor(private readonly inv: InventoryService) {}

  @Get()
  @RequirePermission('canAccessBackOffice', 'isAdminOnTill')
  list(@Ctx() ctx: AuthContext, @Query() q: Record<string, string>) {
    return this.inv.events(ctx, q);
  }
}

@Controller('v1/StockTake')
export class StockTakeController {
  constructor(private readonly inv: InventoryService) {}

  @Get()
  list(@Ctx() ctx: AuthContext, @Query('status') status?: string) {
    return this.inv.listStockTakes(ctx, status);
  }

  @Post()
  create(@Ctx() ctx: AuthContext, @Body() body: Row) {
    return this.inv.createStockTake(ctx, body);
  }

  @Get(':id')
  get(@Ctx() ctx: AuthContext, @Param('id') id: string) {
    return this.inv.getStockTake(ctx, id);
  }

  @Put(':id/items')
  count(@Ctx() ctx: AuthContext, @Param('id') id: string, @Body() body: { items: Array<{ productId?: string; barcode?: string; quantity: number; mode?: 'add' | 'set' }> }) {
    return this.inv.countStockTake(ctx, id, body);
  }

  @Post(':id/complete')
  @HttpCode(200)
  complete(@Ctx() ctx: AuthContext, @Param('id') id: string) {
    return this.inv.completeStockTake(ctx, id);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  cancel(@Ctx() ctx: AuthContext, @Param('id') id: string) {
    return this.inv.cancelStockTake(ctx, id);
  }
}

@Module({ controllers: [StockDocuments,InventoryController, StockEventController, StockTakeController], providers: [InventoryService] })
export class InventoryModule {}
