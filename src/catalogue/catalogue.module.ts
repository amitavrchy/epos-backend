import {areaModifiers,siteRules} from '../setup/sites.js'
import { BadRequestException, Body, ConflictException, Controller, Get, HttpCode, Module, Param, Post, Query } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseService, type Queryable, type Row } from '../database/database.service.js';
import { AuditService } from '../audit/audit.service.js';
import { AllowTokens, type AuthContext, Ctx, RequirePermission } from '../auth/auth-context.js';
import { crudController } from '../common/crud.controller.js';
import { BrandDef, CategoryDef, CourseDef, MultipleChoiceGroupDef, OrderChannelDef, ProductDef, SupplierDef, TaxGroupDef } from '../common/entities.js';
import { EntityRepo, isUuid, toApi } from '../common/entity.js';

const CategoryCrud = crudController({
  path: 'v1/Category',
  def: CategoryDef,
  refs: { parentId: CategoryDef, reportCategoryId: CategoryDef, orderChannelIds: OrderChannelDef, courseId: CourseDef },
  filters: ['parentId', 'showOnTill'],
  async beforeSave(h, ctx, body, existing) {
    if (existing && body.parentId === existing.id) throw new BadRequestException('a category cannot be its own parent');
    if (existing && body.parentId) {
      // Prevent cycles: walk up from the new parent.
      let cur: string | null = body.parentId as string;
      for (let i = 0; cur && i < 50; i++) {
        if (cur === existing.id) throw new BadRequestException('category parent would create a cycle');
        const [row]: Row[] = await h.q.query('SELECT parent_id FROM categories WHERE id = $1 AND business_id = $2', [cur, ctx.businessId]);
        cur = row?.parent_id ?? null;
      }
    }
  },
  async beforeDelete(h, ctx, existing) {
    const [p] = await h.q.query('SELECT count(*)::int AS n FROM products WHERE category_id = $1 AND business_id = $2 AND NOT is_archived', [existing.id, ctx.businessId]);
    if (p.n > 0) throw new ConflictException('category has products; move or archive them first');
  },
});

export async function defaultTaxGroup(q: Queryable, businessId: string): Promise<string | null> {
  const [g] = await q.query(`SELECT id FROM tax_groups WHERE business_id = $1 AND NOT is_deleted ORDER BY (name = 'Standard') DESC, created_at LIMIT 1`, [businessId]);
  return g?.id ?? null;
}

const ProductCrud = crudController({
  path: 'v1/Product',
  def: ProductDef,
  refs: { categoryId: CategoryDef, saleTaxGroupId: TaxGroupDef, eatOutTaxGroupId: TaxGroupDef, brandId: BrandDef, supplierId: SupplierDef },
  filters: ['categoryId', 'supplierId', 'brandId', 'barcode', 'productType', 'sellOnTill'],
  async beforeSave(h, ctx, body, existing) {
    // Master products (F078): the master must be another, non-child product of this business.
    if (body.masterProductId) {
      if (existing && body.masterProductId === existing.id) throw new BadRequestException('a product cannot be its own master');
      const [m] = await h.q.query('SELECT id, master_product_id FROM products WHERE id = $1 AND business_id = $2', [body.masterProductId, ctx.businessId]);
      if (!m) throw new BadRequestException('master product not found');
      if (m.master_product_id) throw new BadRequestException('the master product is itself a child product');
      if (existing) {
        const [kids] = await h.q.query('SELECT 1 FROM products WHERE master_product_id = $1 LIMIT 1', [existing.id]);
        if (kids) throw new BadRequestException('this product is a master for other products');
      }
    }
    if (existing) return;
    const extra: Record<string, unknown> = {};
    const [biz] = await h.q.query('SELECT is_sale_price_inc_tax, is_eat_out_price_inc_tax, is_cost_price_inc_tax FROM businesses WHERE id = $1', [ctx.businessId]);
    if (body.isSalePriceIncTax === undefined) extra.is_sale_price_inc_tax = biz.is_sale_price_inc_tax;
    if (body.isEatOutPriceIncTax === undefined) extra.is_eat_out_price_inc_tax = biz.is_eat_out_price_inc_tax;
    if (body.isCostPriceIncTax === undefined) extra.is_cost_price_inc_tax = biz.is_cost_price_inc_tax;
    if (!body.saleTaxGroupId) extra.sale_tax_group_id = await defaultTaxGroup(h.q, ctx.businessId);
    return extra;
  },
});

/** Product extras: stats, barcode lookup, generate barcode, modifier group assignment. */
@Controller('v1/Product')
export class ProductExtrasController {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  @Get('Stats/summary')
  async stats(@Ctx() ctx: AuthContext) {
    const [r] = await this.db.query(
      `SELECT count(*)::int AS total, count(*) FILTER (WHERE sell_on_till)::int AS on_till, count(*) FILTER (WHERE barcode IS NULL)::int AS without_barcode
         FROM products WHERE business_id = $1 AND NOT is_archived`,
      [ctx.businessId],
    );
    return toApi(r);
  }

  @Get('Barcode/:barcode')
  @AllowTokens('user', 'staff', 'device')
  async byBarcode(@Ctx() ctx: AuthContext, @Param('barcode') barcode: string) {
    const row = await this.db.one('SELECT * FROM products WHERE business_id = $1 AND barcode = $2 AND NOT is_archived', [ctx.businessId, barcode]);
    return row ? toApi(row) : null;
  }

  /** Generates EAN-13 barcodes (in-store prefix 2) for products without one. */
  @Post('GenerateBarcodes')
  @HttpCode(200)
  @RequirePermission('canAccessBackOffice')
  async generate(@Ctx() ctx: AuthContext, @Body() body: { productIds?: string[] }) {
    const ids = Array.isArray(body?.productIds) ? body.productIds.filter(isUuid) : null;
    const rows = await this.db.query(
      'SELECT id FROM products WHERE business_id = $1 AND barcode IS NULL AND NOT is_archived' + (ids ? ' AND id = ANY($2)' : ''),
      ids ? [ctx.businessId, ids] : [ctx.businessId],
    );
    const updated: Array<{ id: string; barcode: string }> = [];
    for (const r of rows) {
      for (let attempt = 0; attempt < 5; attempt++) {
        const code = ean13('20' + String(Math.floor(Math.random() * 1e10)).padStart(10, '0'));
        const clash = await this.db.one('SELECT 1 FROM products WHERE business_id = $1 AND barcode = $2', [ctx.businessId, code]);
        if (clash) continue;
        await this.db.query('UPDATE products SET barcode = $1, updated_at = now() WHERE id = $2', [code, r.id]);
        updated.push({ id: r.id, barcode: code });
        break;
      }
    }
    return { updated };
  }

  @Get(':productId/MultipleChoiceGroups')
  @AllowTokens('user', 'staff', 'device')
  async groups(@Ctx() ctx: AuthContext, @Param('productId') productId: string) {
    await new EntityRepo(this.db, ProductDef).get(ctx, productId);
    const rows = await this.db.query(
      `SELECT g.*, pg.sort_position AS product_sort FROM product_mc_groups pg JOIN multiple_choice_groups g ON g.id = pg.group_id
        WHERE pg.product_id = $1 AND pg.business_id = $2 ORDER BY pg.sort_position, g.till_order`,
      [productId, ctx.businessId],
    );
    return rows.map((r) => toApi(r));
  }

  @Post(':productId/MultipleChoiceGroups')
  @HttpCode(200)
  @RequirePermission('canAccessBackOffice')
  async setGroups(@Ctx() ctx: AuthContext, @Param('productId') productId: string, @Body() body: { groupIds: string[] }) {
    await new EntityRepo(this.db, ProductDef).get(ctx, productId);
    const ids = body?.groupIds;
    if (!Array.isArray(ids) || !ids.every(isUuid)) throw new BadRequestException('groupIds must be an array of UUIDs');
    const groupRepo = new EntityRepo(this.db, MultipleChoiceGroupDef);
    for (const id of ids) await groupRepo.assertExists(ctx, id);
    await this.db.tx(async (q) => {
      await q.query('DELETE FROM product_mc_groups WHERE product_id = $1 AND business_id = $2', [productId, ctx.businessId]);
      for (const [i, id] of ids.entries()) {
        await q.query('INSERT INTO product_mc_groups (business_id, product_id, group_id, sort_position) VALUES ($1,$2,$3,$4)', [ctx.businessId, productId, id, i]);
      }
      await q.query('UPDATE products SET updated_at = now() WHERE id = $1', [productId]);
      await this.audit.log(ctx, { action: 'product.set_modifier_groups', entity: 'product', entityId: productId, after: ids }, q);
    });
    return this.groups(ctx, productId);
  }
}

export function ean13(first12: string): string {
  const digits = first12.slice(0, 12).split('').map(Number);
  const sum = digits.reduce((s, d, i) => s + d * (i % 2 === 0 ? 1 : 3), 0);
  return first12.slice(0, 12) + String((10 - (sum % 10)) % 10);
}

const SupplierCrud = crudController({
  path: 'v1/Supplier',
  def: SupplierDef,
  // BL051: suppliers cannot be deleted once linked to products.
  async beforeDelete(h, ctx, existing) {
    const [p] = await h.q.query('SELECT count(*)::int AS n FROM products WHERE supplier_id = $1 AND business_id = $2', [existing.id, ctx.businessId]);
    if (p.n > 0) throw new ConflictException('supplier is linked to products and cannot be deleted');
  },
});

const BrandCrud = crudController({ path: 'v1/Brand', def: BrandDef });

export interface McOption {
  id: string;
  name: string;
  productId?: string | null;
  salePrice: number;
  eatOutPrice?: number | null;
}

const MultipleChoiceGroupCrud = crudController({
  path: 'v1/MultipleChoiceGroup',
  def: MultipleChoiceGroupDef,
  async beforeSave(h, ctx, body, existing) {
    const min = (body.minSelection ?? existing?.minSelection ?? 0) as number;
    const max = (body.maxSelection ?? existing?.maxSelection ?? 1) as number;
    if (max < min) throw new BadRequestException('maxSelection must be >= minSelection');
    if (body.options === undefined) return;
    if (!Array.isArray(body.options)) throw new BadRequestException('options must be an array');
    const productRepo = new EntityRepo(h.db, ProductDef);
    const clean: McOption[] = [];
    for (const o of body.options as Array<Partial<McOption>>) {
      if (!o || typeof o.name !== 'string' || !o.name.trim()) throw new BadRequestException('options[].name is required');
      if (o.salePrice !== undefined && (!Number.isInteger(o.salePrice) || o.salePrice < 0)) throw new BadRequestException('options[].salePrice must be a non-negative integer (minor units)');
      if (o.productId) await productRepo.assertExists(ctx, o.productId, h.q);
      clean.push({
        id: typeof o.id === 'string' && o.id ? o.id : randomUUID(),
        name: o.name.trim().slice(0, 80),
        productId: o.productId ?? null,
        salePrice: o.salePrice ?? 0,
        eatOutPrice: Number.isInteger(o.eatOutPrice) ? o.eatOutPrice : null,
      });
    }
    body.options = clean;
  },
});

/** Catalogue extras for the till: categories tree with products ordered by till order (BL042). */
@Controller('v1/catalogue')
export class CatalogueController {
  constructor(private readonly db: DatabaseService) {}

  @Get('till')
  @AllowTokens('user', 'staff', 'device')
  async till(@Ctx() ctx: AuthContext, @Query('locationId') locationId?: string) {
    return loadTillCatalogue(this.db, ctx.businessId, ctx.locationId ?? locationId);
  }
}

/** Catalogue bundle used by the till (sync pull). */
export async function loadTillCatalogue(db: Queryable, businessId: string, locationId?: string) {
  const [categories, products, groups, links, taxGroups, taxRates] = await Promise.all([
    db.query('SELECT * FROM categories WHERE business_id = $1 AND NOT is_deleted ORDER BY sort_position, name', [businessId]),
    db.query(
      `SELECT p.*, ps.current_stock FROM products p LEFT JOIN product_stock ps ON ps.product_id = p.id AND ps.location_id = $2
        WHERE p.business_id = $1 AND NOT p.is_archived ORDER BY p.sort_position, p.name`,
      [businessId, isUuid(locationId) ? locationId : null],
    ),
    db.query('SELECT * FROM multiple_choice_groups WHERE business_id = $1 ORDER BY till_order, name', [businessId]),
    db.query('SELECT product_id, group_id, sort_position FROM product_mc_groups WHERE business_id = $1 ORDER BY sort_position', [businessId]),
    db.query('SELECT * FROM tax_groups WHERE business_id = $1 AND NOT is_deleted', [businessId]),
    db.query('SELECT * FROM tax_rates WHERE business_id = $1', [businessId]),
  ]);
  areaModifiers(links,await siteRules(db,businessId,locationId),products.map(p=>p.id))
  const groupsByProduct = new Map<string, string[]>();
  for (const l of links) groupsByProduct.set(l.product_id, [...(groupsByProduct.get(l.product_id) ?? []), l.group_id]);
  return {
    categories: categories.map((c) => toApi(c)),
    products: products.map((p) => ({ ...toApi(p), multipleChoiceGroupIds: groupsByProduct.get(p.id) ?? [] })),
    multipleChoiceGroups: groups.map((g) => toApi(g)),
    taxGroups: taxGroups.map((g) => toApi(g)),
    taxRates: taxRates.map((r) => toApi(r)),
  };
}

@Module({
  controllers: [ProductExtrasController, CatalogueController, CategoryCrud, ProductCrud, SupplierCrud, BrandCrud, MultipleChoiceGroupCrud],
})
export class CatalogueModule {}
