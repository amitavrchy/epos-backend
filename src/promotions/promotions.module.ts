import { BadRequestException, Body, Controller, Get, HttpCode, Module, NotFoundException, Param, Post, Put } from '@nestjs/common';
import { DatabaseService, type Queryable, type Row } from '../database/database.service.js';
import { AuditService } from '../audit/audit.service.js';
import { AllowTokens, type AuthContext, Ctx, RequirePermission } from '../auth/auth-context.js';
import { crudController } from '../common/crud.controller.js';
import { PriceBandDef, PromotionDef } from '../common/entities.js';
import { randomInt } from 'node:crypto';
import { localTime } from '../sales/promotions.js';
import { isUuid, toApi } from '../common/entity.js';

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

function checkSchedule(v: Row) {
  for (const k of ['startTime', 'endTime'] as const) if (v[k] && !TIME.test(String(v[k]))) throw new BadRequestException(k + ' must be HH:MM (24h)');
  const days = v.days;
  if (days !== undefined && days !== null && (!Array.isArray(days) || !days.every((d: unknown) => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6)))
    throw new BadRequestException('days must be an array of weekday numbers 0 (Sunday) to 6');
  if (v.startDate && v.endDate && String(v.endDate) < String(v.startDate)) throw new BadRequestException('endDate is before startDate');
}

async function checkIds(q: Queryable, table: string, ids: unknown, businessId: string, label: string) {
  if (ids !== undefined && (!Array.isArray(ids) || !ids.every(isUuid))) throw new BadRequestException(label + ' must contain valid IDs');
  const list = (ids ?? []) as string[];
  if (!list.length) return;
  const [{ n }] = await q.query(`SELECT count(*)::int AS n FROM ${table} WHERE id = ANY($1) AND business_id = $2`, [list, businessId]);
  if (n !== new Set(list).size) throw new BadRequestException(label + ' contains an unknown id');
}

/** Promotions (F021-F023): type-specific fields are validated against the merged record. */
const PromotionCrud = crudController({
  path: 'v1/Promotion',
  def: PromotionDef,
  beforeSave: async (h, ctx, body, existing) => {
    const v: Row = { ...existing, ...body };
    checkSchedule(v);
    const type = v.promotionType;
    if (type === 'x_for_y') {
      if (!Number.isInteger(v.buyQuantity) || v.buyQuantity < 2) throw new BadRequestException('buyQuantity (2 or more) is required for X for Y');
      if (!Number.isInteger(v.payQuantity) || v.payQuantity < 0 || v.payQuantity >= v.buyQuantity) throw new BadRequestException('payQuantity must be less than buyQuantity');
    }
    if (type === 'x_for_price' && (!Number.isInteger(v.buyQuantity) || v.buyQuantity < 1 || !Number.isInteger(v.price))) throw new BadRequestException('buyQuantity and price are required for X for a price');
    if (type === 'percentage' && !(Number(v.percentage) > 0)) throw new BadRequestException('percentage is required');
    if (type === 'meal_deal') {
      const groups = v.mealGroups;
      if (!Number.isInteger(v.price)) throw new BadRequestException('price is required for a meal deal');
      if (!Array.isArray(groups) || !groups.length) throw new BadRequestException('mealGroups needs at least one group');
      for (const [i, g] of groups.entries()) {
        if (!g || typeof g.name !== 'string' || !g.name.trim()) throw new BadRequestException('mealGroups[' + i + '].name is required');
        if (!Number.isInteger(g.quantity) || g.quantity < 1) throw new BadRequestException('mealGroups[' + i + '].quantity must be 1 or more');
        if (!(g.productIds?.length || g.categoryIds?.length)) throw new BadRequestException('mealGroups[' + i + '] needs products or categories');
        await checkIds(h.q, 'products', g.productIds, ctx.businessId, 'mealGroups[' + i + '].productIds');
        await checkIds(h.q, 'categories', g.categoryIds, ctx.businessId, 'mealGroups[' + i + '].categoryIds');
      }
    } else {
      if (v.scope === 'category' && !(v.categoryIds ?? []).length) throw new BadRequestException('choose at least one category');
      if (v.scope === 'product' && !(v.productIds ?? []).length) throw new BadRequestException('choose at least one product');
    }
    await checkIds(h.q, 'categories', body.categoryIds, ctx.businessId, 'categoryIds');
    await checkIds(h.q, 'products', body.productIds, ctx.businessId, 'productIds');
    await checkIds(h.q, 'customer_types', body.customerTypeIds, ctx.businessId, 'customerTypeIds');
    await checkIds(h.q, 'locations', body.locationIds, ctx.businessId, 'locationIds');
  },
});

/** Price bands (F025). Explicit product prices are managed with GET/PUT v1/PriceBand/:id/Prices. */
const PriceBandCrud = crudController({
  path: 'v1/PriceBand',
  def: PriceBandDef,
  beforeSave: async (h, ctx, body, existing) => {
    checkSchedule({ ...existing, ...body });
    await checkIds(h.q, 'locations', body.locationIds, ctx.businessId, 'locationIds');
    await checkIds(h.q, 'devices', body.deviceIds, ctx.businessId, 'deviceIds');
  },
});

@Controller('v1/PriceBand')
export class PriceBandPricesController {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  private async band(q: Queryable, ctx: AuthContext, id: string) {
    const [b] = await q.query('SELECT id FROM price_bands WHERE id = $1 AND business_id = $2', [isUuid(id) ? id : null, ctx.businessId]);
    if (!b) throw new NotFoundException('price band not found');
    return b;
  }

  @Get(':id/Prices')
  async prices(@Ctx() ctx: AuthContext, @Param('id') id: string) {
    await this.band(this.db, ctx, id);
    const rows = await this.db.query(
      `SELECT bp.product_id, bp.price, bp.eat_out_price, p.name, p.sale_price, p.eat_out_price AS base_eat_out_price
         FROM price_band_prices bp JOIN products p ON p.id = bp.product_id WHERE bp.price_band_id = $1 ORDER BY p.name`,
      [id],
    );
    return rows.map((r) => toApi(r));
  }

  /** Replace the band's explicit prices: [{ productId, price, eatOutPrice? }]. */
  @Put(':id/Prices')
  @RequirePermission('canAccessBackOffice')
  async setPrices(@Ctx() ctx: AuthContext, @Param('id') id: string, @Body() body: { prices: Array<{ productId: string; price: number; eatOutPrice?: number | null }> }) {
    const list = body?.prices;
    if (!Array.isArray(list) || new Set(list.map(p=>p?.productId)).size !== list.length) throw new BadRequestException('prices array is required');
    for (const [i, p] of list.entries()) {
      if (!isUuid(p?.productId)) throw new BadRequestException('prices[' + i + '].productId is required');
      if (!Number.isInteger(p.price) || p.price < 0) throw new BadRequestException('prices[' + i + '].price must be a non-negative integer');
      if (p.eatOutPrice !== undefined && p.eatOutPrice !== null && (!Number.isInteger(p.eatOutPrice) || p.eatOutPrice < 0)) throw new BadRequestException('prices[' + i + '].eatOutPrice is invalid');
    }
    return this.db.tx(async (q) => {
      await this.band(q, ctx, id);
      await checkIds(q, 'products', list.map((p) => p.productId), ctx.businessId, 'prices');
      await q.query('DELETE FROM price_band_prices WHERE price_band_id = $1', [id]);
      for (const p of list)
        await q.query('INSERT INTO price_band_prices (price_band_id, product_id, business_id, price, eat_out_price) VALUES ($1,$2,$3,$4,$5)', [id, p.productId, ctx.businessId, p.price, p.eatOutPrice ?? null]);
      await this.audit.log(ctx, { action: 'price_band.prices', entity: 'price_band', entityId: id, after: { count: list.length } }, q);
      return { count: list.length };
    });
  }
}

@Controller('v1/Product')
export class CatalogueToolsController {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  @Post(':productId/GenerateBarcode')
  @RequirePermission('canAccessBackOffice')
  async barcode(@Ctx() ctx: AuthContext, @Param('productId') id: string) {
    return this.db.tx(async q => {
      const [p] = await q.query('SELECT barcode FROM products WHERE business_id=$1 AND id=$2 AND NOT is_archived FOR UPDATE',[ctx.businessId,isUuid(id)?id:null]);
      if (!p) throw new NotFoundException('product not found');
      if (p.barcode) throw new BadRequestException('product already has a barcode');
      // Restricted-circulation EAN-13 for internal use.
      const stem = '04' + String(randomInt(10000000000)).padStart(10,'0');
      const sum = stem.split('').reduce((s,n,i)=>s+Number(n)*(i%2?3:1),0);
      const barcode = stem + (10-sum%10)%10;
      await q.query('UPDATE products SET barcode=$2,updated_at=now() WHERE id=$1',[id,barcode]);
      await this.audit.log(ctx,{action:'product.barcode', entity:'product',entityId:id,after:{barcode}},q);
      return { barcode };
    });
  }

  /**
   * Product matrix (F074, BL038): one product per size x colour combination, copied from the base product, which is
   * then archived. Variants share variant_group_id (the base id) so tills can show one button with a picker.
   */
  @Post([':productId/Variants', ':productId/GenerateProductVariants'])
  @HttpCode(201)
  @RequirePermission('canAccessBackOffice')
  async variants(@Ctx() ctx: AuthContext, @Param('productId') productId: string, @Body() body: { sizes?: string[]; colours?: string[]; prices?: Record<string, number>; keepBase?: boolean }) {
    const clean = (a?: string[]) => [...new Set((Array.isArray(a) ? a : []).map((x) => String(x).trim()).filter(Boolean))];
    const sizes = clean(body?.sizes);
    const colours = clean(body?.colours);
    if (!sizes.length && !colours.length) throw new BadRequestException('give sizes and/or colours');
    if ((sizes.length || 1) * (colours.length || 1) > 100) throw new BadRequestException('at most 100 variants at once');
    const combos: Array<{ size: string | null; colour: string | null }> = [];
    for (const size of sizes.length ? sizes : [null]) for (const colour of colours.length ? colours : [null]) combos.push({ size, colour });
    if (combos.length > 100) throw new BadRequestException('at most 100 variants at once');
    return this.db.tx(async (q) => {
      const [base] = await q.query('SELECT * FROM products WHERE id = $1 AND business_id = $2 AND NOT is_archived FOR UPDATE', [isUuid(productId) ? productId : null, ctx.businessId]);
      if (!base) throw new NotFoundException('product not found');
      if (base.variant_group_id) throw new BadRequestException('product is already a variant');
      const cols = (await q.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'products' AND table_schema = current_schema()`))
        .map((c) => c.column_name as string)
        .filter((c) => !['id', 'name', 'barcode', 'sku', 'size', 'colour', 'sale_price', 'variant_group_id', 'variant_group_name', 'created_at', 'updated_at'].includes(c));
      const list = cols.map((c) => '"' + c + '"').join(', ');
      const created: Row[] = [];
      for (const c of combos) {
        const label = [c.size, c.colour].filter(Boolean).join(' / ');
        const price = body?.prices?.[label] ?? base.sale_price;
        if (!Number.isInteger(price) || price < 0) throw new BadRequestException('price for ' + label + ' is invalid');
        const [row] = await q.query(
          `INSERT INTO products (name, size, colour, sale_price, variant_group_id, variant_group_name, ${list})
           SELECT $2, $3, $4, $5, $1, name, ${list} FROM products WHERE id = $1 RETURNING id, name, size, colour, sale_price`,
          [base.id, (base.name + ' - ' + label).slice(0, 120), c.size, c.colour, price],
        );
        await q.query('INSERT INTO product_mc_groups (business_id, product_id, group_id, sort_position) SELECT business_id, $2, group_id, sort_position FROM product_mc_groups WHERE product_id = $1', [base.id, row.id]);
        created.push(toApi(row));
      }
      if (!body?.keepBase) await q.query('UPDATE products SET is_archived = true, updated_at = now() WHERE id = $1', [base.id]);
      await this.audit.log(ctx, { action: 'product.variants', entity: 'product', entityId: base.id, after: { count: created.length } }, q);
      return { variantGroupId: base.id, variants: created };
    });
  }
}

/** Age verification results from the till (F087), shown in Auditing > Age verification. */
@Controller('v1/age-checks')
export class AgeCheckController {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  @Post()
  @HttpCode(201)
  @AllowTokens('staff')
  async record(@Ctx() ctx: AuthContext, @Body() body: { productId: string; result: 'verified' | 'declined'; method?: 'visual' | 'dob'; dateOfBirth?: string; saleRef?: string; customerId?: string }) {
    if (!['verified', 'declined'].includes(body?.result)) throw new BadRequestException('result must be verified or declined');
    const [p] = await this.db.query(
      'SELECT p.id, p.name, greatest(p.age_restriction,c.age_restriction,0) AS age,b.timezone,s.is_minor FROM products p JOIN businesses b ON b.id=p.business_id JOIN staff s ON s.id=$3 AND s.business_id=b.id LEFT JOIN categories c ON c.id = p.category_id WHERE p.id = $1 AND p.business_id = $2',
      [isUuid(body.productId) ? body.productId : null, ctx.businessId,ctx.staffId],
    );
    if (!p) throw new NotFoundException('product not found');
    if (!p.age || !body.saleRef || typeof body.saleRef!=='string' || body.saleRef.length>120) throw new BadRequestException('restricted product and sale reference required');
    if (body.method && !['visual','dob'].includes(body.method)) throw new BadRequestException('invalid verification method');
    if (p.is_minor && body.result==='verified') throw new BadRequestException('adult staff approval required');
    let result=body.result;
    if(body.method==='dob'){
      const dob=body.dateOfBirth ?? '';
      const today=localTime(new Date(),p.timezone).date;
      if(!/^\d{4}-\d{2}-\d{2}$/.test(dob) || !Number.isFinite(Date.parse(dob)) || new Date(dob).toISOString().slice(0,10)!==dob || dob>today || dob<'1900-01-01') throw new BadRequestException('enter a valid date of birth');
      const years=Number(today.slice(0,4))-Number(dob.slice(0,4))-Number(today.slice(5)<dob.slice(5));
      if(years<p.age) result='declined';
    }
    await this.audit.log(ctx, {
      action: 'age.' + result,
      entity: 'product',
      entityId: p.id,
      after: { product: p.name, required: p.age, method: body.method ?? 'visual', saleRef:body.saleRef, customerId:body.customerId ?? null },
    });
    return { ok: result==='verified', result };
  }
}

@Controller('v1/PriceSchedule')
class ScheduleController {
  constructor(private readonly db:DatabaseService){}
  @Get(['','PriceBands'])
  @AllowTokens('user','staff','device')
  async schedules(@Ctx() ctx:AuthContext) {
    return (await this.db.query('SELECT * FROM price_bands WHERE business_id=$1 ORDER BY priority,name',[ctx.businessId])).map(r=>toApi(r));
  }
}

@Module({ controllers: [ScheduleController, PromotionCrud, PriceBandCrud, PriceBandPricesController, CatalogueToolsController, AgeCheckController] })
export class PromotionsModule {}
