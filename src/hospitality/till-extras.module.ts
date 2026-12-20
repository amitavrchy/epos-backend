import { BadRequestException, Body, Controller, Get, HttpCode, Module, NotFoundException, Param, Post, Put, Query } from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';
import { AuditService } from '../audit/audit.service.js';
import { AllowTokens, type AuthContext, Ctx, RequirePermission, assertPermission, hasPermission } from '../auth/auth-context.js';
import { crudController } from '../common/crud.controller.js';
import { LocationDef, NotePresetDef, ServiceStageDef } from '../common/entities.js';
import { isUuid, toApi } from '../common/entity.js';
import { defaultTaxGroup } from '../catalogue/catalogue.module.js';

/** Predefined item notes (F076), optionally limited to categories. */
const NotePresetCrud = crudController({
  path: 'v1/NotePreset',
  def: NotePresetDef,
  beforeSave: async (h, ctx, body) => {
    const ids = (body.categoryIds as string[] | undefined) ?? [];
    if (!ids.length) return;
    const [{ n }] = await h.q.query('SELECT count(*)::int AS n FROM categories WHERE id = ANY($1) AND business_id = $2', [ids, ctx.businessId]);
    if (n !== new Set(ids).size) throw new BadRequestException('categoryIds contains an unknown category');
  },
});

/** Table service stages (F112): named stages with colour and alert time. */
const ServiceStageCrud = crudController({ path: 'v1/ServiceStage', def: ServiceStageDef, refs: { locationId: LocationDef } });

@Controller('v1/ProductAvailability')
export class ProductAvailabilityController {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  /** Products marked unavailable ("86'd", F086) at a location. */
  @Get()
  @AllowTokens('user', 'staff', 'device')
  async list(@Ctx() ctx: AuthContext, @Query('locationId') locationId?: string) {
    const loc = ctx.locationId ?? locationId;
    const rows = await this.db.query(
      `SELECT u.product_id, u.location_id, u.created_at, p.name FROM product_unavailable u JOIN products p ON p.id = u.product_id
        WHERE u.business_id = $1 AND ($2::uuid IS NULL OR u.location_id = $2) ORDER BY p.name`,
      [ctx.businessId, isUuid(loc) ? loc : null],
    );
    return rows.map((r) => ({ productId: r.product_id, locationId: r.location_id, name: r.name, since: r.created_at }));
  }

  /** Mark a product available / unavailable at the till's location (or a given location from Back Office). */
  @Put(':productId')
  @AllowTokens('user', 'staff')
  async set(@Ctx() ctx: AuthContext, @Param('productId') productId: string, @Body() body: { available: boolean; locationId?: string }) {
    if (!hasPermission(ctx, 'canAccessTillAdminOptions')) assertPermission(ctx, 'canAccessBackOffice', 'change product availability');
    if (typeof body?.available !== 'boolean') throw new BadRequestException('available (boolean) is required');
    const loc = ctx.locationId ?? body.locationId;
    if (!isUuid(loc)) throw new BadRequestException('locationId is required');
    const [p] = await this.db.query('SELECT id, name FROM products WHERE id = $1 AND business_id = $2', [isUuid(productId) ? productId : null, ctx.businessId]);
    if (!p) throw new NotFoundException('product not found');
    const [l] = await this.db.query('SELECT id FROM locations WHERE id = $1 AND business_id = $2', [loc, ctx.businessId]);
    if (!l) throw new BadRequestException('location not found');
    if (body.available) await this.db.query('DELETE FROM product_unavailable WHERE product_id = $1 AND location_id = $2', [p.id, loc]);
    else
      await this.db.query('INSERT INTO product_unavailable (business_id, product_id, location_id, staff_id) VALUES ($1,$2,$3,$4) ON CONFLICT (product_id, location_id) DO NOTHING', [
        ctx.businessId,
        p.id,
        loc,
        ctx.staffId ?? null,
      ]);
    await this.audit.log(ctx, { action: body.available ? 'product.available' : 'product.86', entity: 'product', entityId: p.id, after: { locationId: loc } });
    return { productId: p.id, locationId: loc, available: body.available };
  }
}

@Controller('v1/Product')
export class ProductDuplicateController {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  /** Duplicate a product (F070): copies all fields except barcode, plus its modifier group links. */
  @Post(':productId/Duplicate')
  @HttpCode(201)
  @RequirePermission('canAccessBackOffice')
  async duplicate(@Ctx() ctx: AuthContext, @Param('productId') productId: string) {
    return this.db.tx(async (q) => {
      const [p] = await q.query('SELECT id, name FROM products WHERE id = $1 AND business_id = $2', [isUuid(productId) ? productId : null, ctx.businessId]);
      if (!p) throw new NotFoundException('product not found');
      const cols = (await q.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'products' AND table_schema = current_schema()`))
        .map((c) => c.column_name as string)
        .filter((c) => !['id', 'name', 'barcode', 'created_at', 'updated_at'].includes(c));
      const list = cols.map((c) => '"' + c + '"').join(', ');
      const [copy] = await q.query(`INSERT INTO products (name, ${list}) SELECT left(name, 113) || ' (copy)', ${list} FROM products WHERE id = $1 RETURNING id, name`, [p.id]);
      await q.query('INSERT INTO product_mc_groups (business_id, product_id, group_id, sort_position) SELECT business_id, $2, group_id, sort_position FROM product_mc_groups WHERE product_id = $1', [
        p.id,
        copy.id,
      ]);
      await this.audit.log(ctx, { action: 'product.duplicate', entity: 'product', entityId: copy.id, after: { from: p.id } }, q);
      return { id: copy.id, name: copy.name };
    });
  }

  /** Quick-add a product from the till (F082): name, price, optional category and barcode; business tax defaults. */
  @Post('FromTill')
  @HttpCode(201)
  @AllowTokens('staff', 'user')
  async fromTill(@Ctx() ctx: AuthContext, @Body() body: { name?: string; salePrice?: number; categoryId?: string | null; barcode?: string | null; isVariablePrice?: boolean }) {
    if (!hasPermission(ctx, 'canAccessTillAdminOptions')) assertPermission(ctx, 'canAccessBackOffice', 'add products');
    const name = String(body?.name ?? '').trim();
    if (!name || name.length > 120) throw new BadRequestException('name (1-120 chars) is required');
    const price = body.salePrice ?? 0;
    if (!Number.isInteger(price) || price < 0) throw new BadRequestException('salePrice must be a non-negative integer in minor units');
    const barcode = body.barcode ? String(body.barcode).trim() : null;
    return this.db.tx(async (q) => {
      if (body.categoryId) {
        const [c] = await q.query('SELECT id FROM categories WHERE id = $1 AND business_id = $2', [isUuid(body.categoryId) ? body.categoryId : null, ctx.businessId]);
        if (!c) throw new BadRequestException('category not found');
      }
      if (barcode) {
        const [dup] = await q.query('SELECT id FROM products WHERE business_id = $1 AND barcode = $2 AND NOT is_archived', [ctx.businessId, barcode]);
        if (dup) throw new BadRequestException('barcode is already used by another product');
      }
      const [biz] = await q.query('SELECT is_sale_price_inc_tax FROM businesses WHERE id = $1', [ctx.businessId]);
      const taxGroupId = await defaultTaxGroup(q, ctx.businessId);
      const [row] = await q.query(
        `INSERT INTO products (business_id, name, category_id, sale_price, is_sale_price_inc_tax, sale_tax_group_id, barcode, is_variable_price, track_stock)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,false) RETURNING *`,
        [ctx.businessId, name, body.categoryId || null, price, biz?.is_sale_price_inc_tax ?? true, taxGroupId, barcode, !!body.isVariablePrice],
      );
      await this.audit.log(ctx, { action: 'product.create_on_till', entity: 'product', entityId: row.id, after: { name, salePrice: price } }, q);
      return toApi(row);
    });
  }
}

@Module({ controllers: [ProductAvailabilityController, ProductDuplicateController, NotePresetCrud, ServiceStageCrud] })
export class TillExtrasModule {}
