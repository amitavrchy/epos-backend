import type { Row } from '../database/database.service.js';

/** Receipt payload in the shape accepted by epos-device-integration POST /api/printers/:id/receipt (amounts in major units). */
export interface ReceiptData {
  header?: { businessName?: string; addressLines?: string[]; phone?: string; taxNumber?: string };
  title?: string;
  receiptNumber?: string;
  orderNumber?: string;
  table?: string;
  staff?: string;
  customer?: string;
  dateTime?: string;
  items: Array<{ name: string; quantity: number; unitPrice: number; total?: number; modifiers?: string[]; note?: string; discount?: number }>;
  subtotal?: number;
  serviceCharge?: number;
  discounts?: Array<{ name: string; amount: number }>;
  taxes?: Array<{ name: string; rate?: number; amount: number }>;
  total: number;
  payments?: Array<{ method: string; amount: number; reference?: string; change?: number }>;
  change?: number;
  footerLines?: string[];
  barcode?: string;
  qr?: string;
  currencySymbol?: string;
  openDrawer?: boolean;
}

const SYMBOLS: Record<string, string> = { GBP: '£', USD: '$', EUR: '€', AUD: '$', CAD: '$', NZD: '$' };
const major = (minor: number) => Math.round(minor) / 100;

/**
 * Builds a printable receipt (F064 receipt customisation) or a bill (F018, kind = 'bill').
 * Receipt settings: displayName, taxNumber, message, footerMessage, showTaxBreakdown, showItemNotes, groupItems,
 * printBarcode, qrUrl, refundDays, showCustomerAddress.
 */
export function buildReceipt(txn: Row, business: Row, kind: 'receipt' | 'bill' = 'receipt', customer?: Row, split?: number): ReceiptData {
  const rs = (business.receiptSettings ?? {}) as Record<string, any>;
  const items = (txn.items as Row[]).filter((i) => i.status === 'active');
  const parents = items.filter((i) => !i.parentItemId);
  // Lines show price-as-entered (before discounts); discounts and taxes are summarised below (subtotal = sum of lines).
  let lines = parents.map((p) => {
    const kids = items.filter((k) => k.parentItemId === p.id);
    const qty = Number(p.quantity);
    const unit = p.unitPrice + kids.reduce((s: number, k: Row) => s + k.unitPrice, 0);
    return {
      name: p.name,
      quantity: qty,
      unitPrice: major(unit),
      total: major(Math.round(unit * qty)),
      modifiers: kids.map((k) => k.name + (k.unitPrice ? ' +' + major(k.unitPrice).toFixed(2) : '')),
      note: rs.showItemNotes === false ? undefined : (p.notes ?? undefined),
      discount: p.discountAmount ? major(p.discountAmount) : undefined,
    };
  });
  if (rs.groupItems) {
    const grouped = new Map<string, (typeof lines)[number]>();
    for (const l of lines) {
      const key = l.name + '|' + l.unitPrice + '|' + (l.modifiers ?? []).join(',') + '|' + (l.discount ?? '');
      const g = grouped.get(key);
      if (g && !l.note) {
        g.quantity += l.quantity;
        g.total = Math.round((g.total + l.total) * 100) / 100;
      } else grouped.set(key + (l.note ? '|' + Math.random() : ''), { ...l });
    }
    lines = [...grouped.values()];
  }
  if(txn.containerFees)lines.push({name:'Container deposits',quantity:1,unitPrice:major(txn.containerFees),total:major(txn.containerFees),modifiers:[],note:undefined,discount:undefined});
  const basketDiscount = parents.reduce((s, p) => s + p.basketDiscountPortion, 0);
  const promos = ((txn.promotions ?? []) as Array<{ name: string; amount: number; times: number }>).filter((p) => p.amount > 0);
  const promoTotal = promos.reduce((s, p) => s + p.amount, 0);
  const tenders = (txn.tenders ?? []) as Row[];
  const footer: string[] = [];
  const note=tenders.find(t=>t.accountKind==="note"&&t.noteCode && t.noteBalance>0);
  if(txn.cashAdjustment)footer.push('Cash Rounded Adjustment '+major(txn.cashAdjustment).toFixed(2));
  if(txn.surcharge)footer.push('Card fee '+major(txn.surcharge).toFixed(2));
  for(const g of txn.gifts??[])footer.push('Gift card '+major(g.issued).toFixed(2),g.barcode)
  if(rs.feedbackQr&&kind==='receipt')footer.push('Rate your visit 1 to 5 stars · scan the QR code')
  if(txn.tip)footer.push('Gratuity '+major(txn.tip).toFixed(2));
  if(txn.earnedPoints)footer.push('Points earned '+txn.earnedPoints);
  for(const t of tenders)if(t.noteCode)footer.push((t.accountKind==='gift'?'Gift card ':'Credit note ')+t.noteCode,'Balance '+major(t.noteBalance).toFixed(2));
  if (rs.message) footer.push(String(rs.message));
  if (kind === 'receipt' && Number.isInteger(rs.refundDays) && rs.refundDays > 0) footer.push('Refunds within ' + rs.refundDays + ' days with this receipt');
  if (rs.footerMessage) footer.push(String(rs.footerMessage));
  if (kind === 'bill') footer.push('This is not a receipt');
  const addressLines = [business.address1, business.address2, [business.town, business.postCode].filter(Boolean).join(' ')].filter((x) => x && String(x).trim());
  if (rs.showCustomerAddress && customer?.address) {
    const a = customer.address as Record<string, string>;
    footer.push(['Customer:', a.line1, a.town, a.postCode].filter(Boolean).join(' '));
  }
  return {
    header: { businessName: rs.displayName || business.name, addressLines, phone: business.phone ?? undefined, taxNumber: rs.taxNumber || business.taxNumber || undefined },
    title: kind === 'bill' ? 'BILL' : txn.total < 0 ? 'REFUND' : undefined,
    receiptNumber: kind === 'receipt' ? txn.barcode : undefined,
    orderNumber: txn.ticketNumber ?? undefined,
    table: txn.tableName ?? (txn.tabNumber ? 'Tab ' + txn.tabNumber : undefined),
    staff: txn.staffName ?? undefined,
    customer: txn.customerName?.trim() || undefined,
    dateTime: new Date(txn.completedAt ?? txn.createdAt).toLocaleString('en-GB'),
    items: lines,
    subtotal: major(txn.subtotal+(txn.containerFees??0)),
    // Promotions are listed by name (F021); the remaining discount total is shown as one line.
    discounts: [
      ...promos.map((p) => ({ name: p.name + (p.times > 1 ? ' x' + p.times : ''), amount: major(p.amount) })),
      ...(txn.cashDiscount?[{name:'Cash discount',amount:major(txn.cashDiscount)}]:[]),
      ...(txn.discountTotal - promoTotal-(txn.cashDiscount??0) > 0 ? [{ name: basketDiscount ? 'Discounts' : 'Item discounts', amount: major(txn.discountTotal - promoTotal-(txn.cashDiscount??0)) }] : []),
    ],
    taxes: rs.showTaxBreakdown === false ? [] : ((txn.taxes ?? []) as Row[]).map((t) => ({ name: t.name, rate: t.percentage, amount: major(t.tax) })),
    serviceCharge: txn.serviceCharge ? major(txn.serviceCharge) : undefined,
    total: major(txn.total),
    payments: kind === 'bill' ? [] : tenders.map((t) => ({ method: t.name, amount: major(t.amount + t.changeGiven), reference: t.last4 ? '****' + t.last4 : undefined, change: t.changeGiven ? major(t.changeGiven) : undefined })),
    change: kind === 'bill' ? undefined : txn.changeGiven ? major(txn.changeGiven) : undefined,
    footerLines:
      kind === 'bill' && split && split > 1
        ? ['Split ' + split + ' ways: ' + (SYMBOLS[business.currency] ?? '') + (Math.ceil(txn.total / split) / 100).toFixed(2) + ' each', ...footer]
        : footer,
    barcode: kind==='receipt' && note ? note.noteCode : kind === 'receipt' && rs.printBarcode !== false ? txn.barcode : undefined,
    qr: kind==='receipt'&&rs.feedbackQr&&txn.reviewToken?(process.env.STORE_URL||'http://localhost:3000')+'/?review='+txn.reviewToken:rs.qrUrl || undefined,
    currencySymbol: SYMBOLS[business.currency] ?? '',
  };
}
