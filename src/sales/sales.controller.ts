import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { DatabaseService, type Row } from '../database/database.service.js';
import { AuditService } from '../audit/audit.service.js';
import { AllowTokens, type AuthContext, Ctx, RequirePermission } from '../auth/auth-context.js';
import { toApi } from '../common/entity.js';
import { buildReceipt } from './receipt.js';
import { SalesService, type DraftInput, type PayInput } from './sales.service.js';
import type { Discount } from './calc.js';

@Controller('v1/Transaction')
export class TransactionController {
  constructor(
    private readonly sales: SalesService,
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  @Get()
  list(@Ctx() ctx: AuthContext, @Query() q: Record<string, string>) {
    return this.sales.list(ctx, { ...q, limit: Number(q.limit) || undefined, offset: Number(q.offset) || undefined });
  }

  @Get('AssignedTabs')
  tabs(@Ctx() ctx: AuthContext, @Query('locationId') locationId?: string) {
    return this.sales.assignedTabs(ctx, locationId);
  }

  @Get('Barcode/:barcode')
  byBarcode(@Ctx() ctx: AuthContext, @Param('barcode') barcode: string) {
    return this.sales.byBarcode(ctx, barcode);
  }

  @Get('Table/:tableId')
  byTable(@Ctx() ctx: AuthContext, @Param('tableId') tableId: string) {
    return this.sales.activeForTable(ctx, tableId);
  }

  @Get(':id')
  get(@Ctx() ctx: AuthContext, @Param('id') id: string) {
    return this.sales.get(ctx, id);
  }

  /** Receipt / bill payload for the device bridge (F064, F018). */
  @Get(':id/receipt')
  async receipt(@Ctx() ctx: AuthContext, @Param('id') id: string, @Query('kind') kind?: string, @Query('split') split?: string) {
    const txn = await this.sales.get(ctx, id);
    const business = toApi(await this.db.one('SELECT * FROM businesses WHERE id = $1', [ctx.businessId]));
    const [location]=await this.db.query("SELECT receipt_footer FROM locations WHERE business_id=$1 AND id=$2",[ctx.businessId,txn.locationId])
    if(location?.receipt_footer)business.receiptSettings={...business.receiptSettings,footerMessage:location.receipt_footer}
    const customer = txn.customerId ? toApi(await this.db.one('SELECT * FROM customers WHERE id = $1', [txn.customerId])) : undefined;
    const k = kind === 'bill' ? 'bill' : 'receipt';
    if (k === 'receipt' && txn.status !== 'completed') throw new BadRequestException('receipts are available for completed transactions; print a bill instead');
    const n = Math.floor(Number(split) || 0);
    if (n && (n < 2 || n > 50)) throw new BadRequestException('split must be between 2 and 50');
    return buildReceipt(txn, business as Row, k, customer as Row | undefined, n || undefined);
  }

  @Post(':id/digital')
  @AllowTokens('staff')
  async digital(@Ctx() ctx:AuthContext,@Param('id') id:string,@Body() b:{channel:string;recipient:string}){
    if(typeof b.recipient!=='string'||b.recipient.length>200||!(b.channel==='sms'?/^\+?\d{7,15}$/.test(b.recipient):b.channel==='email'&&/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(b.recipient)))throw new BadRequestException('Invalid destination');
    const receipt=await this.receipt(ctx,id);
    const [row]=await this.db.query("INSERT INTO message_outbox(business_id,channel,recipient,kind,payload) VALUES($1,$2,$3,'receipt',$4::text::jsonb) RETURNING id",[ctx.businessId,b.channel,b.recipient,JSON.stringify(receipt)]);
    return row;
  }

  @Post(':id/print')
  @HttpCode(200)
  async print(@Ctx() ctx: AuthContext, @Param('id') id: string, @Body() body: { kind?: string; split?: number }) {
    const r = await this.receipt(ctx, id, body?.kind, body?.split ? String(body.split) : undefined);
    await this.audit.log(ctx, { action: body?.kind === 'bill' ? 'transaction.print_bill' : 'transaction.reprint', entity: 'transaction', entityId: id });
    return r;
  }

  @Post()
  @AllowTokens('staff')
  @RequirePermission('canAccessTill')
  create(@Ctx() ctx: AuthContext, @Body() body: DraftInput) {
    return this.sales.saveDraft(ctx, body);
  }

  @Put(':id')
  @AllowTokens('staff')
  @RequirePermission('canAccessTill')
  update(@Ctx() ctx: AuthContext, @Param('id') id: string, @Body() body: DraftInput) {
    return this.sales.saveDraft(ctx, body, id);
  }

  @Delete(':id')
  @AllowTokens('staff')
  @HttpCode(200)
  cancel(@Ctx() ctx: AuthContext, @Param('id') id: string) {
    return this.sales.cancel(ctx, id);
  }
}

/** Action endpoints from the API tab (/api/v1/transactions/{id}/...). */
@Controller('v1/transactions')
export class TransactionActionsController {
  constructor(private readonly sales: SalesService) {}

  private async existingLines(ctx: AuthContext, id: string) {
    const t = await this.sales.get(ctx, id);
    return { t, lines: (t.items as Row[]).filter((i) => !i.parentItemId && i.status === 'active').map((i) => ({ id: i.id, quantity: Number(i.quantity), discount: i.discount })) };
  }

  @Post(':id/pay')
  @HttpCode(200)
  @AllowTokens('staff')
  pay(@Ctx() ctx: AuthContext, @Param('id') id: string, @Body() body: PayInput) {
    return this.sales.pay(ctx, id, body);
  }

  @Post(':id/void-line')
  @HttpCode(200)
  @AllowTokens('staff')
  voidLine(@Ctx() ctx: AuthContext, @Param('id') id: string, @Body() body: { itemId: string; reason?: string; reasonId?: string }) {
    return this.sales.voidLine(ctx, id, body);
  }

  @Post(':id/hold')
  @HttpCode(200)
  @AllowTokens('staff')
  async hold(@Ctx() ctx: AuthContext, @Param('id') id: string) {
    const { lines } = await this.existingLines(ctx, id);
    return this.sales.saveDraft(ctx, { lines, action: 'hold' }, id);
  }

  /** Order / layaway: saves and produces kitchen tickets (F108, F119). */
  @Post(':id/order')
  @HttpCode(200)
  @AllowTokens('staff')
  async order(@Ctx() ctx: AuthContext, @Param('id') id: string) {
    const { lines } = await this.existingLines(ctx, id);
    return this.sales.saveDraft(ctx, { lines, action: 'order' }, id);
  }

  @Post(':id/move')
  @HttpCode(200)
  @AllowTokens('staff')
  move(@Ctx() ctx: AuthContext, @Param('id') id: string, @Body() body: { tableId?: string | null; tabNumber?: number | null; items?: Array<{ itemId: string; quantity?: number }>; covers?: number }) {
    return this.sales.move(ctx, id, body);
  }

  @Post(':id/fire-course')
  @HttpCode(200)
  @AllowTokens('staff')
  fire(@Ctx() ctx: AuthContext, @Param('id') id: string, @Body() body: { courseId: string }) {
    return this.sales.fireCourse(ctx, id, body?.courseId);
  }

  @Post(':id/stage')
  @HttpCode(200)
  @AllowTokens('staff', 'user')
  stage(@Ctx() ctx: AuthContext, @Param('id') id: string, @Body() body: { stageId: string | null }) {
    return this.sales.setStage(ctx, id, body?.stageId ?? null);
  }

  /** Apply an item discount (itemId) or basket discount (no itemId). Pass discount null to remove. */
  @Post(':id/discount')
  @HttpCode(200)
  @AllowTokens('staff')
  async discount(@Ctx() ctx: AuthContext, @Param('id') id: string, @Body() body: { itemId?: string; discount: Discount | null }) {
    const { lines } = await this.existingLines(ctx, id);
    if (body?.itemId) {
      const line = lines.find((l) => l.id === body.itemId);
      if (!line) throw new BadRequestException('line not found');
      line.discount = body.discount ?? null;
      return this.sales.saveDraft(ctx, { lines }, id);
    }
    return this.sales.saveDraft(ctx, { lines, basketDiscount: body?.discount ?? null }, id);
  }
}

@Controller('v1/kitchen')
export class KitchenController {
  constructor(private readonly sales: SalesService) {}

  @Get('tickets')
  @AllowTokens('user', 'staff', 'device')
  tickets(@Ctx() ctx: AuthContext, @Query('status') status?: string, @Query('channelId') channelId?: string) {
    return this.sales.kitchenTickets(ctx, { status, channelId });
  }

  @Patch('tickets/:id')
  @AllowTokens('user', 'staff', 'device')
  update(@Ctx() ctx: AuthContext, @Param('id') id: string, @Body() body: { status: string }) {
    return this.sales.updateTicket(ctx, id, body?.status);
  }
}
