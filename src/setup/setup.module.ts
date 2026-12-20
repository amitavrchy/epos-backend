import { BadRequestException, Body, ConflictException, Controller, Get, HttpCode, Module, Param, Post, Put } from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';
import { AuditService } from '../audit/audit.service.js';
import { AllowTokens, type AuthContext, Ctx, RequirePermission } from '../auth/auth-context.js';
import { crudController } from '../common/crud.controller.js';
import {
  CashReasonDef,
  CourseDef,
  DeviceDef,
  DiscountReasonDef,
  LocationDef,
  OrderChannelDef,
  PrinterDef,
  RefundReasonDef,
  TaxGroupDef,
  TaxRateDef,
  TenderTypeDef,
} from '../common/entities.js';
import { EntityRepo, toApi, validate, type EntityDef } from '../common/entity.js';
import { randomKey } from '../auth/crypto.js';

/** Company details incl. tax inc/exc flags (F029) and receipt customisation (F064). */
export const CompanyDef: EntityDef = {
  table: 'businesses',
  name: 'company',
  fields: {
    name: { type: 'string', required: true, max: 120 },
    taxNumber: { type: 'string', max: 60 },
    currency: { type: 'string', max: 3 },
    uiLanguage: { type: 'string', max: 10 },
    address1: { type: 'string', max: 200 },
    address2: { type: 'string', max: 200 },
    town: { type: 'string', max: 100 },
    county: { type: 'string', max: 100 },
    postCode: { type: 'string', max: 20 },
    phone: { type: 'string', max: 40 },
    email: { type: 'string', max: 200 },
    serviceChargePercentage: { type: 'number', min: 0, max: 100 },
    serviceChargeCoversThreshold: { type: 'int', min: 0, max: 999 },
    mustOrderOnTab:{type:'bool'},
    setCoversOnTablePlan: { type: 'bool' },
    displayImage:{type:'string',max:1500000}, tippingEnabled:{type:'bool'}, measurementsEnabled:{type:'bool'},
    cashDiscountEnabled:{type:'bool'},cashDiscountFixed:{type:'money',min:0},cashDiscountPercent:{type:'number',min:0,max:100},
    ebtAuthorized:{type:'bool'},postTaxDiscounts:{type:'bool'},
    ageChecksEnabled:{type:'bool'},
    loyaltyEnabled:{type:'bool'},
    paymentsMode: { type: 'enum', values: ['full', 'lite'] },
    payoutSchedule: { type: 'enum', values: ['standard', 'next_day'] },
    payoutAccountLast4: { type: 'string', max: 4 },
    troncMethod: { type: 'enum', values: ['hours', 'equal'] },
    troncIncludeServiceCharge: { type: 'bool' },
    callerIdEnabled: { type: 'bool' },
    invoicePrefix: { type: 'string', max: 12 },
    invoiceTermsDays: { type: 'int', min: 0, max: 365 },
    pointValue:{type:'money',min:1}, minimumPoints:{type:'int',min:1},
    qualifyingSpend:{type:'money',min:1},pointsPerSpend:{type:'int',min:0},proRata:{type:'bool'},
    timezone: { type: 'string', max: 60 },
    isSalePriceIncTax: { type: 'bool' },
    isEatOutPriceIncTax: { type: 'bool' },
    isCostPriceIncTax: { type: 'bool' },
    showIncExcTaxOption: { type: 'bool' },
    receiptSettings: { type: 'json' },
  },
};

const RECEIPT_KEYS: Record<string, 'string' | 'bool' | 'int'> = {
  displayName: 'string',
  taxNumber: 'string',
  refundDays: 'int',
  message: 'string',
  footerMessage: 'string',
  showTaxBreakdown: 'bool',
  emailReceipt: 'bool',
  showCustomerBalance: 'bool',
  showCustomerAddress: 'bool',
  showItemNotes: 'bool',
  groupItems: 'bool',
  printBarcode: 'bool',
  fontSize: 'string',
  logoUrl: 'string',
  qrUrl: 'string',
  feedbackQr: 'bool',reviewUrl:'string',
  printReceiptAfterEachTransaction: 'bool',
};

/** Validates receipt settings; logo must be a data URL/URL; logo limits (BL078) are checked when data URL. */
export function sanitiseReceiptSettings(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object') throw new BadRequestException('receiptSettings must be an object');
  const out: Record<string, unknown> = {};
  for (const [k, t] of Object.entries(RECEIPT_KEYS)) {
    const v = (input as Record<string, unknown>)[k];
    if (v === undefined || v === null) continue;
    if (t === 'bool' && typeof v !== 'boolean') throw new BadRequestException('receiptSettings.' + k + ' must be boolean');
    if (t === 'int' && (!Number.isInteger(v) || (v as number) < 0)) throw new BadRequestException('receiptSettings.' + k + ' must be a non-negative integer');
    if (t === 'string' && typeof v !== 'string') throw new BadRequestException('receiptSettings.' + k + ' must be a string');
    out[k] = v;
  }
  if (typeof out.reviewUrl === 'string' && out.reviewUrl && !out.reviewUrl.startsWith('https://')) throw new BadRequestException('Use an HTTPS review URL');
  const logo = out.logoUrl as string | undefined;
  if (logo?.startsWith('data:')) {
    const b64 = logo.split(',')[1] ?? '';
    if ((b64.length * 3) / 4 > 80 * 1024) throw new BadRequestException('receipt logo must be under 80KB (256x256 recommended)');
  }
  if (out.fontSize !== undefined && !['small', 'normal', 'large'].includes(out.fontSize as string)) throw new BadRequestException('receiptSettings.fontSize must be small, normal or large');
  return out;
}

@Controller('v1/CompanyDetails')
export class CompanyController {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  @Get()
  @AllowTokens('user', 'staff', 'device')
  async get(@Ctx() ctx: AuthContext) {
    const row = await this.db.one('SELECT * FROM businesses WHERE id = $1', [ctx.businessId]);
    const { plan: _p, status: _s, ...rest } = toApi(row);
    return rest;
  }

  @Put()
  @RequirePermission('canAccessBackOffice')
  async update(@Ctx() ctx: AuthContext, @Body() body: Record<string, unknown>) {
    const input = { ...body };
    if(input.displayImage && (typeof input.displayImage!=='string'|| !/^data:image\/(png|jpeg|webp);base64,[a-z0-9+/=]+$/i.test(input.displayImage)))throw new BadRequestException('Invalid display image');
    if(input.timezone!==undefined){
      if(typeof input.timezone!=='string'||!input.timezone.trim())throw new BadRequestException('Invalid time zone');
      try{new Intl.DateTimeFormat('en',{timeZone:input.timezone})}catch{throw new BadRequestException('Invalid time zone')}
    }
    for(const key of ['minimumPoints','qualifyingSpend','pointsPerSpend','pointValue','loyaltyEnabled','proRata']) if(input[key]===null||input[key]==='') throw new BadRequestException(key+' is required');
    if (input.receiptSettings !== undefined) input.receiptSettings = sanitiseReceiptSettings(input.receiptSettings);
    if (input.currency !== undefined && (typeof input.currency !== 'string' || !/^[A-Z]{3}$/.test(input.currency))) throw new BadRequestException('currency must be an ISO 4217 code');
    const values = validate(CompanyDef, input, 'update');
    const before = await this.get(ctx);
    const merged={...before,...input};
    if (merged.payoutSchedule === 'next_day' && merged.currency !== 'USD') throw new BadRequestException('Next-day payouts are available for US (USD) businesses only');
    if (input.payoutAccountLast4 !== undefined && input.payoutAccountLast4 !== null && (typeof input.payoutAccountLast4 !== 'string' || !/^[0-9]{4}$/.test(input.payoutAccountLast4))) throw new BadRequestException('Store only the last 4 digits of the payout account');
    if(merged.cashDiscountEnabled && (merged.currency!=='USD'||(Number(merged.cashDiscountFixed)>0)===(Number(merged.cashDiscountPercent)>0)))throw new BadRequestException('Cash discount requires USD and exactly one fixed or percentage value');
    const cols = Object.keys(values);
    if (cols.length) {
      await this.db.query(
        'UPDATE businesses SET ' + cols.map((c, i) => c + ' = $' + (i + 2) + (c === 'receipt_settings' ? '::text::jsonb' : '')).join(', ') + ' WHERE id = $1',
        [ctx.businessId, ...Object.values(values)],
      );
    }
    const after = await this.get(ctx);
    await this.audit.log(ctx, { action: 'company.update', entity: 'company', entityId: ctx.businessId, before, after });
    return after;
  }
}

const LocationCrud = crudController({
  path: 'v1/Location',
  def: LocationDef,
  async beforeSave(h, ctx, body, existing) {
    if (body.isDefault === true) await h.q.query('UPDATE locations SET is_default = false WHERE business_id = $1 AND id <> $2', [ctx.businessId, existing?.id ?? '00000000-0000-0000-0000-000000000000']);
  },
  async beforeDelete(h, ctx, existing) {
    const [d] = await h.q.query('SELECT count(*)::int AS n FROM devices WHERE location_id = $1 AND business_id = $2', [existing.id, ctx.businessId]);
    if (d.n > 0) throw new ConflictException('location has devices; disable it instead');
  },
});

const DeviceCrud = crudController({
  path: 'v1/Device',
  def: DeviceDef,
  refs: { locationId: LocationDef },
  filters: ['locationId', 'deviceType'],
  present: ({ boundFingerprint: _f, ...r }) => r,
  async beforeSave(_h, _ctx, _body, existing) {
    if (!existing) return { licence_key: randomKey() };
  },
  // BL075: devices with transaction history can only be disabled.
  async beforeDelete(h, ctx, existing) {
    const [t] = await h.q.query('SELECT count(*)::int AS n FROM transactions WHERE device_id = $1 AND business_id = $2', [existing.id, ctx.businessId]);
    if (t.n > 0) throw new ConflictException('device has transaction history and can only be disabled');
    await h.q.query('DELETE FROM end_of_days WHERE device_id = $1 AND business_id = $2', [existing.id, ctx.businessId]);
  },
});

@Controller('v1/Device')
export class DeviceLicenceController {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  /** Unassigns the licence so it can be bound to another terminal (BL073 warns about unsynced data). */
  @Post(':id/unbind')
  @HttpCode(200)
  @RequirePermission('canAccessBackOffice')
  async unbind(@Ctx() ctx: AuthContext, @Param('id') id: string) {
    const repo = new EntityRepo(this.db, DeviceDef);
    await repo.get(ctx, id);
    await this.db.query(`UPDATE devices SET licence_status = 'unbound', bound_fingerprint = NULL, bound_at = NULL WHERE id = $1 AND business_id = $2`, [id, ctx.businessId]);
    await this.audit.log(ctx, { action: 'device.unbind', entity: 'device', entityId: id });
    const { boundFingerprint: _f, ...rest } = await repo.get(ctx, id);
    return rest;
  }
}

const TaxRateCrud = crudController({ path: 'v1/TaxRate', def: { ...TaxRateDef, fields: { ...TaxRateDef.fields, percentage: { ...TaxRateDef.fields.percentage, immutable: false } } } });

const TaxGroupCrud = crudController({
  path: 'v1/TaxGroup',
  def: TaxGroupDef,
  refs: { taxRateIds: TaxRateDef },
  async beforeSave(h, ctx, body, existing) {
    const kind = (body.kind ?? existing?.kind ?? 'standard') as string;
    const ids = (body.taxRateIds ?? existing?.taxRateIds ?? []) as string[];
    if (kind === 'standard' && ids.length !== 1) throw new BadRequestException('a standard tax group has exactly one tax rate');
    if (kind === 'combined') {
      if (ids.length < 2) throw new BadRequestException('a combined tax group needs at least two tax rates');
      const [b] = await h.q.query('SELECT currency FROM businesses WHERE id = $1', [ctx.businessId]);
      if (b.currency !== 'USD') throw new BadRequestException('combined tax rates only apply to US businesses');
    }
  },
});

const TenderTypeCrud = crudController({ path: 'v1/TenderType', def: TenderTypeDef,beforeSave:async(_h,_ctx,body,existing)=>{
      const v={...existing,...body};
      if(v.roundingStep&&(![5,10,25,50].includes(Number(v.roundingStep))||v.classification!=='cash'))throw new BadRequestException('Choose a cash step of 5, 10, 25 or 50')
      if(v.benefit&&(v.classification!=='card'||!v.isIntegrated||Number(v.surchargePercent)))throw new BadRequestException('EBT requires an integrated card without fees')
      if(Number(v.surchargePercent)&&v.classification!=='card')throw new BadRequestException('Only card tenders support surcharges')
      if(v.accountKind && (v.classification!=='other'||v.isIntegrated))throw new BadRequestException('Account tenders must be non-integrated Other tenders');
    } });
const RefundReasonCrud = crudController({ path: 'v1/RefundReason', def: RefundReasonDef });
const DiscountReasonCrud = crudController({ path: 'v1/DiscountReason', def: DiscountReasonDef });
const CashReasonCrud = crudController({ path: 'v1/CashReason', def: CashReasonDef, filters: ['kind'] });
const OrderChannelCrud = crudController({ path: 'v1/OrderChannel', def: OrderChannelDef });
const CourseCrud = crudController({ path: 'v1/Course', def: CourseDef });

/** Order / receipt printers registry (F175 order printer wizard saves here). */
const PrinterCrud = crudController({
  path: 'v1/Printer',
  def: PrinterDef,
  refs: { locationId: LocationDef, deviceId: DeviceDef },
  filters: ['locationId', 'deviceId', 'role'],
  writePermission: ['canAccessBackOffice', 'isAdminOnTill'],
  async beforeSave(h, ctx, body) {
    const channels = body.channels as unknown;
    if (channels === undefined) return;
    if (!Array.isArray(channels)) throw new BadRequestException('channels must be an array of { channelId, copies }');
    for (const c of channels as Array<{ channelId?: unknown; copies?: unknown }>) {
      if (typeof c?.channelId !== 'string') throw new BadRequestException('channels[].channelId is required');
      if (c.copies !== undefined && (!Number.isInteger(c.copies) || (c.copies as number) < 1 || (c.copies as number) > 5)) throw new BadRequestException('channels[].copies must be 1-5');
      await new EntityRepo(h.db, OrderChannelDef).assertExists(ctx, c.channelId, h.q);
    }
  },
});

@Module({
  controllers: [
    CompanyController,
    DeviceLicenceController,
    LocationCrud,
    DeviceCrud,
    TaxRateCrud,
    TaxGroupCrud,
    TenderTypeCrud,
    RefundReasonCrud,
    DiscountReasonCrud,
    CashReasonCrud,
    OrderChannelCrud,
    CourseCrud,
    PrinterCrud,
  ],
})
export class SetupModule {}
