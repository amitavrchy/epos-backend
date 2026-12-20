import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, NotFoundException, Param, Post, Query } from '@nestjs/common';
import { AllowTokens, Ctx, RequirePermission, type AuthContext } from '../auth/auth-context.js';
import { AuditService } from '../audit/audit.service.js';
import { DatabaseService, type Row } from '../database/database.service.js';
import { isUuid, toApi } from '../common/entity.js';

/**
 * Customer invoicing (F101). An invoice is issued for a completed sale with a customer and gets the next number from
 * the business's sequence (prefix + zero padded counter). Invoices are printed A4 from the Back Office or a
 * Windows/laptop till; the invoice number is deliberately not printed on the receipt.
 */
@Controller('v1')
export class InvoicesController {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  @Post('Transaction/:id/invoice')
  @AllowTokens('user', 'staff')
  @RequirePermission('canAccessBackOffice', 'canAccessCustomers')
  async issue(@Ctx() ctx: AuthContext, @Param('id') id: string, @Body() body: { notes?: string }) {
    if (!isUuid(id)) throw new BadRequestException('invalid transaction id');
    const invoiceId = await this.db.tx(async (q) => {
      const [t] = await q.query('SELECT id, status, customer_id, total FROM transactions WHERE id = $1 AND business_id = $2 FOR UPDATE', [id, ctx.businessId]);
      if (!t) throw new NotFoundException('transaction not found');
      const [existing] = await q.query('SELECT id FROM invoices WHERE transaction_id = $1', [id]);
      if (existing) return existing.id as string;
      if (t.status !== 'completed') throw new ConflictException('Only completed sales can be invoiced');
      if (!t.customer_id) throw new BadRequestException('Attach a customer to the sale before invoicing');
      if (t.total <= 0) throw new BadRequestException('Refunds and zero-value sales cannot be invoiced');
      const [seq] = await q.query('UPDATE businesses SET invoice_next = invoice_next + 1 WHERE id = $1 RETURNING invoice_prefix, invoice_next - 1 AS n, invoice_terms_days', [ctx.businessId]);
      const number = seq.invoice_prefix + String(seq.n).padStart(6, '0');
      const notes = body?.notes ? String(body.notes).slice(0, 500) : null;
      const [inv] = await q.query(
        `INSERT INTO invoices (business_id, number, transaction_id, customer_id, due_at, notes, created_by) VALUES ($1, $2, $3, $4, now() + ($5::int * interval '1 day'), $6, $7) RETURNING id`,
        [ctx.businessId, number, id, t.customer_id, seq.invoice_terms_days, notes, ctx.userId ?? ctx.staffId ?? null],
      );
      await this.audit.log(ctx, { action: 'invoice.issue', entity: 'transaction', entityId: id, after: { number } }, q);
      return inv.id as string;
    });
    return this.get(ctx, invoiceId);
  }

  @Get('invoices')
  @AllowTokens('user', 'staff')
  @RequirePermission('canAccessBackOffice', 'canAccessCustomers')
  async list(@Ctx() ctx: AuthContext, @Query() f: { customerId?: string; limit?: string }) {
    const params: unknown[] = [ctx.businessId];
    let where = '';
    if (isUuid(f.customerId)) {
      params.push(f.customerId);
      where = ' AND i.customer_id = $2';
    }
    const rows = await this.db.query(
      `SELECT i.id, i.number, i.issued_at, i.due_at, i.transaction_id, t.total, t.barcode AS receipt, c.forename || ' ' || coalesce(c.surname, '') AS customer_name, c.business_name
         FROM invoices i JOIN transactions t ON t.id = i.transaction_id JOIN customers c ON c.id = i.customer_id
        WHERE i.business_id = $1 ${where} ORDER BY i.issued_at DESC LIMIT ${Math.min(500, Math.max(1, Number(f.limit) || 200))}`,
      params,
    );
    return rows.map((r) => toApi(r));
  }

  @Get('invoices/:id')
  @AllowTokens('user', 'staff')
  @RequirePermission('canAccessBackOffice', 'canAccessCustomers')
  async get(@Ctx() ctx: AuthContext, @Param('id') id: string): Promise<Row> {
    if (!isUuid(id)) throw new BadRequestException('invalid invoice id');
    const [inv] = await this.db.query('SELECT * FROM invoices WHERE id = $1 AND business_id = $2', [id, ctx.businessId]);
    if (!inv) throw new NotFoundException('invoice not found');
    const [b] = await this.db.query('SELECT name, tax_number, address1, address2, town, county, post_code, phone, email, currency FROM businesses WHERE id = $1', [ctx.businessId]);
    const [c] = await this.db.query('SELECT title, forename, surname, business_name, email_address, contact_number, address FROM customers WHERE id = $1', [inv.customer_id]);
    const [t] = await this.db.query('SELECT completed_at, total, tax_total, discount_total, service_charge, tip, barcode FROM transactions WHERE id = $1', [inv.transaction_id]);
    const items = await this.db.query(
      `SELECT name, quantity::float AS quantity, unit_price, line_total, tax_amount, tax_rates FROM transaction_items
        WHERE transaction_id = $1 AND status = 'active' AND parent_item_id IS NULL ORDER BY created_at, id`,
      [inv.transaction_id],
    );
    const tenders = await this.db.query('SELECT name, amount, account_kind FROM tenders WHERE transaction_id = $1 ORDER BY created_at', [inv.transaction_id]);
    const taxes = new Map<string, number>();
    for (const it of items) {
      const rates = ((it.tax_rates as Row[]) ?? []).filter((r) => Number(r.percentage) > 0);
      const pct = rates.reduce((a, r) => a + Number(r.percentage), 0);
      let left = Number(it.tax_amount);
      rates.forEach((r, i) => {
        const part = i === rates.length - 1 ? left : Math.round((Number(it.tax_amount) * Number(r.percentage)) / pct);
        left -= part;
        const label = String(r.name) + ' ' + String(Number(r.percentage)) + '%';
        taxes.set(label, (taxes.get(label) ?? 0) + part);
      });
    }
    const onAccount = tenders.filter((x) => x.account_kind === 'credit').reduce((a, x) => a + x.amount, 0);
    return {
      ...toApi(inv),
      business: toApi(b),
      customer: toApi(c),
      sale: toApi(t),
      items: items.map((x) => toApi(x)),
      taxBreakdown: [...taxes.entries()].map(([label, amount]) => ({ label: label.trim(), amount })),
      tenders: tenders.map((x) => toApi(x)),
      amountDue: onAccount,
      status: onAccount > 0 ? 'on account' : 'paid',
    };
  }
}

/** Caller ID (F181): look up the caller's number against customer phone numbers. Enabled per business. */
@Controller('v1/caller-id')
export class CallerIdController {
  constructor(private readonly db: DatabaseService) {}

  @Get('lookup')
  @AllowTokens('staff', 'user')
  async lookup(@Ctx() ctx: AuthContext, @Query('number') number?: string) {
    const [b] = await this.db.query('SELECT caller_id_enabled FROM businesses WHERE id = $1', [ctx.businessId]);
    if (!b?.caller_id_enabled) throw new ForbiddenException('Caller ID is not enabled for this business');
    const digits = String(number ?? '').replace(/\D/g, '');
    if (digits.length < 6 || digits.length > 20) return { number: number ?? null, customer: null };
    // Compare on the last 9 digits so +44 7700 900123 matches 07700 900123.
    const tail = digits.slice(-9);
    const rows = await this.db.query(
      `SELECT id, forename, surname, business_name, customer_type_id, contact_number, current_balance, current_points, address, notes FROM customers
        WHERE business_id = $1 AND (right(regexp_replace(coalesce(contact_number, ''), '\\D', '', 'g'), 9) = $2 OR right(regexp_replace(coalesce(contact_number2, ''), '\\D', '', 'g'), 9) = $2)
        ORDER BY created_at LIMIT 2`,
      [ctx.businessId, tail],
    );
    const [last] = rows.length
      ? await this.db.query("SELECT completed_at, total FROM transactions WHERE customer_id = $1 AND status = 'completed' ORDER BY completed_at DESC LIMIT 1", [rows[0].id])
      : [];
    return { number, customer: rows[0] ? toApi(rows[0]) : null, ambiguous: rows.length > 1, lastVisit: last ? toApi(last) : null };
  }
}
