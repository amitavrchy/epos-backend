import type { INestApplication } from '@nestjs/common';
import { createApp, setupBusiness, staffLogin } from './helpers.js';

type Biz = Awaited<ReturnType<typeof setupBusiness>>;

async function catalogue(b: Biz) {
  const channels = (await b.owner.get('/v1/OrderChannel').expect(200)).body as Array<{ id: string; name: string }>;
  const kitchen = channels.find((c) => c.name === 'Kitchen')!.id;
  const bar = channels.find((c) => c.name === 'Bar')!.id;
  const food = (await b.owner.post('/v1/Category', { name: 'Food', orderChannelIds: [kitchen] }).expect(201)).body;
  const drinks = (await b.owner.post('/v1/Category', { name: 'Drinks', orderChannelIds: [bar], isWet: true }).expect(201)).body;
  const burger = (await b.owner.post('/v1/Product', { name: 'Burger', salePrice: 1000, eatOutPrice: 900, costPrice: 300, categoryId: food.id, barcode: '2000000000015' }).expect(201)).body;
  const cola = (await b.owner.post('/v1/Product', { name: 'Cola', salePrice: 250, costPrice: 50, categoryId: drinks.id }).expect(201)).body;
  const open = (await b.owner.post('/v1/Product', { name: 'Open price', salePrice: 0, isVariablePrice: true, categoryId: food.id }).expect(201)).body;
  await b.owner.post('/v1/Inventory/' + burger.id + '/Update', { mode: 'set', quantity: 20, locationId: b.locationId }).expect(200);
  await b.owner.post('/v1/Inventory/' + cola.id + '/Update', { mode: 'set', quantity: 50, locationId: b.locationId }).expect(200);
  return { kitchen, bar, food, drinks, burger, cola, open };
}

const stockOf = async (b: Biz, productId: string) =>
  (await b.owner.get('/v1/Inventory/' + productId).expect(200)).body.stock.find((s: { locationId: string }) => s.locationId === b.locationId).currentStock as number;

describe('Phase 1 till sales, refunds and discounts', () => {
  let app: INestApplication;
  beforeAll(async () => {
    app = await createApp();
  }, 60000);
  afterAll(async () => {
    await app?.close();
  });

  it('requires the till to be opened with a float first (BL025)', async () => {
    const b = await setupBusiness(app);
    const { burger } = await catalogue(b);
    const cur = (await b.till.get('/v1/end-of-day/' + b.deviceId + '/current').expect(200)).body;
    expect(cur.needsFloat).toBe(true);
    const res = await b.till.post('/v1/Transaction', { lines: [{ productId: burger.id, quantity: 1 }] }).expect(409);
    expect(res.body.code).toBe('TILL_NOT_OPEN');
  });

  it('processes a sale with split tenders, change, stock and receipt (F001, F002, F004)', async () => {
    const b = await setupBusiness(app);
    const { burger, cola } = await catalogue(b);
    await b.till.post('/v1/end-of-day/' + b.deviceId + '/open', { float: 10000 }).expect(201);
    const t = (await b.till.post('/v1/Transaction', { lines: [{ productId: burger.id, quantity: 2 }, { productId: cola.id, quantity: 1 }] }).expect(201)).body;
    expect(t.total).toBe(2250);
    expect(t.taxTotal).toBe(375); // 20% VAT inclusive
    expect(t.barcode).toMatch(/^RECB\d+$/);
    expect(t.txnNumber).toBe(1);
    // card cannot over-tender
    await b.till.post('/v1/transactions/' + t.id + '/pay', { tenderTypeId: b.tender('Card'), amount: 3000 }).expect(400);
    const p1 = (await b.till.post('/v1/transactions/' + t.id + '/pay', { tenderTypeId: b.tender('Card'), amount: 1000, idempotencyKey: 'k1' }).expect(200)).body;
    expect(p1.completed).toBe(false);
    expect(p1.balance).toBe(1250);
    // retry with same key does not double-charge (BL085)
    const dup = (await b.till.post('/v1/transactions/' + t.id + '/pay', { tenderTypeId: b.tender('Card'), amount: 1000, idempotencyKey: 'k1' }).expect(200)).body;
    expect(dup.duplicate).toBe(true);
    expect(dup.paid).toBe(1000);
    const p2 = (await b.till.post('/v1/transactions/' + t.id + '/pay', { tenderTypeId: b.tender('Cash'), amount: 2000, idempotencyKey: 'k2' }).expect(200)).body;
    expect(p2.completed).toBe(true);
    expect(p2.change).toBe(750);
    expect(p2.openDrawer).toBe(true);
    expect(p2.status).toBe('completed');
    expect(await stockOf(b, burger.id)).toBe(18);
    // completed transactions are immutable
    await b.till.put('/v1/Transaction/' + t.id, { lines: [] }).expect(409);
    await b.till.post('/v1/transactions/' + t.id + '/pay', { tenderTypeId: b.tender('Cash'), amount: 100 }).expect(409);
    const receipt = (await b.till.get('/v1/Transaction/' + t.id + '/receipt').expect(200)).body;
    expect(receipt.total).toBe(22.5);
    expect(receipt.barcode).toBe(t.barcode);
    expect(receipt.payments).toHaveLength(2);
    expect(receipt.change).toBe(7.5);
    expect(receipt.taxes[0].amount).toBe(3.75);
    const second = (await b.till.post('/v1/Transaction', { lines: [{ productId: cola.id, quantity: 1 }] }).expect(201)).body;
    expect(second.txnNumber).toBe(2);
  });

  it('enforces variable price, whole quantities and dining option eat-out price (F114)', async () => {
    const b = await setupBusiness(app);
    const { burger, open } = await catalogue(b);
    await b.till.post('/v1/end-of-day/' + b.deviceId + '/open', { float: 0 }).expect(201);
    await b.till.post('/v1/Transaction', { lines: [{ productId: open.id, quantity: 1 }] }).expect(400);
    const v = (await b.till.post('/v1/Transaction', { lines: [{ productId: open.id, quantity: 1, unitPrice: 777 }] }).expect(201)).body;
    expect(v.total).toBe(777);
    await b.till.post('/v1/Transaction', { lines: [{ productId: burger.id, quantity: 1.5 }] }).expect(400);
    await b.till.post('/v1/Transaction', { lines: [{ productId: burger.id, quantity: 1, unitPrice: 1 }] }).expect(400);
    const to = (await b.till.post('/v1/Transaction', { diningOption: 'take_away', lines: [{ productId: burger.id, quantity: 1 }] }).expect(201)).body;
    expect(to.total).toBe(900);
    expect(to.priceMode).toBe('eat_out');
  });

  it('applies item and basket discounts within role limits (F019, BL014)', async () => {
    const b = await setupBusiness(app);
    const { burger, cola } = await catalogue(b);
    await b.till.post('/v1/end-of-day/' + b.deviceId + '/open', { float: 0 }).expect(201);
    const reasons = (await b.owner.get('/v1/DiscountReason').expect(200)).body;
    const t = (
      await b.till
        .post('/v1/Transaction', {
          lines: [{ productId: burger.id, quantity: 1, discount: { mode: 'percentage', value: 10, reasonId: reasons[0].id } }, { productId: cola.id, quantity: 2 }],
          basketDiscount: { mode: 'amount', value: 100 },
        })
        .expect(201)
    ).body;
    expect(t.subtotal).toBe(1500);
    expect(t.discountTotal).toBe(200);
    expect(t.total).toBe(1300);
    const set = (await b.till.post('/v1/transactions/' + t.id + '/discount', { itemId: t.items[0].id, discount: { mode: 'set_price', value: 800 } }).expect(200)).body;
    expect(set.items[0].discountAmount).toBe(200);
    // cashier: max 10% item discount, no basket discounts
    const roles = (await b.owner.get('/v1/Role')).body;
    const cashierRole = roles.find((r: { name: string }) => r.name.startsWith('Cashier'));
    const s = (await b.owner.post('/v1/Staff', { name: 'Casey', roleId: cashierRole.id, pin: '2222' }).expect(201)).body;
    const cashier = await staffLogin(app, b.deviceToken, s.id, '2222');
    await cashier.post('/v1/Transaction', { lines: [{ productId: burger.id, quantity: 1, discount: { mode: 'percentage', value: 20 } }] }).expect(403);
    await cashier.post('/v1/Transaction', { lines: [{ productId: burger.id, quantity: 1, discount: { mode: 'percentage', value: 10 } }] }).expect(201);
    await cashier.post('/v1/Transaction', { lines: [{ productId: burger.id, quantity: 1 }], basketDiscount: { mode: 'percentage', value: 5 } }).expect(403);
    await b.till.post('/v1/Transaction', { lines: [{ productId: burger.id, quantity: 1, discount: { mode: 'percentage', value: 150 } }] }).expect(400);
    const audit = (await b.owner.get('/v1/audit?action=line.discount').expect(200)).body;
    expect(audit.length).toBeGreaterThan(0);
  });

  it('deletes unordered lines vs voids ordered lines (F007)', async () => {
    const b = await setupBusiness(app);
    const { burger, cola } = await catalogue(b);
    await b.till.post('/v1/end-of-day/' + b.deviceId + '/open', { float: 0 }).expect(201);
    const t = (await b.till.post('/v1/Transaction', { lines: [{ productId: burger.id, quantity: 1 }, { productId: cola.id, quantity: 1 }] }).expect(201)).body;
    // delete cola (unordered): omit from lines
    const d = (await b.till.put('/v1/Transaction/' + t.id, { lines: [{ id: t.items[0].id, quantity: 1 }] }).expect(200)).body;
    expect(d.items).toHaveLength(1);
    expect(d.total).toBe(1000);
    // void unordered -> must delete
    await b.till.post('/v1/transactions/' + t.id + '/void-line', { itemId: t.items[0].id }).expect(409);
    const o = (await b.till.post('/v1/transactions/' + t.id + '/order').expect(200)).body;
    expect(o.status).toBe('ordered');
    expect(o.tickets).toHaveLength(1);
    expect(o.tickets[0].channelName).toBe('Kitchen');
    // ordered lines cannot be deleted or have quantity changed
    await b.till.put('/v1/Transaction/' + t.id, { lines: [] }).expect(409);
    await b.till.put('/v1/Transaction/' + t.id, { lines: [{ id: t.items[0].id, quantity: 2 }] }).expect(409);
    // cashier without Allow All Void Lines cannot void
    const roles = (await b.owner.get('/v1/Role')).body;
    const s = (await b.owner.post('/v1/Staff', { name: 'Vic', roleId: roles.find((r: { name: string }) => r.name.startsWith('Cashier')).id, pin: '3333' })).body;
    const cashier = await staffLogin(app, b.deviceToken, s.id, '3333');
    await cashier.post('/v1/transactions/' + t.id + '/void-line', { itemId: t.items[0].id }).expect(403);
    const v = (await b.till.post('/v1/transactions/' + t.id + '/void-line', { itemId: t.items[0].id, reason: 'Customer changed mind' }).expect(200)).body;
    expect(v.total).toBe(0);
    expect(v.items[0].status).toBe('voided');
    expect(v.tickets[0].kind).toBe('void');
    const voids = (await b.till.get('/v1/end-of-day/' + b.deviceId + '/summary').expect(200)).body.voids;
    expect(voids.map((x: { action: string }) => x.action)).toEqual(['line.delete', 'line.void']);
  });

  it('refunds without receipt need a reason and permission (F009, F013)', async () => {
    const b = await setupBusiness(app);
    const { burger } = await catalogue(b);
    await b.till.post('/v1/end-of-day/' + b.deviceId + '/open', { float: 5000 }).expect(201);
    await b.till.post('/v1/Transaction', { lines: [{ productId: burger.id, quantity: -1 }] }).expect(400);
    const reasons = (await b.owner.get('/v1/RefundReason')).body as Array<{ id: string; returnToStock: boolean }>;
    const damaged = reasons.find((r) => !r.returnToStock)!;
    const r = (await b.till.post('/v1/Transaction', { lines: [{ productId: burger.id, quantity: -1, refundReasonId: damaged.id }] }).expect(201)).body;
    expect(r.total).toBe(-1000);
    const done = (await b.till.post('/v1/transactions/' + r.id + '/pay', { tenderTypeId: b.tender('Cash'), amount: 1000 }).expect(200)).body;
    expect(done.completed).toBe(true);
    expect(done.tenders[0].amount).toBe(-1000);
    // damaged items do not go back to stock
    expect(await stockOf(b, burger.id)).toBe(20);
  });

  it('refunds with receipt barcode, partial and capped quantities, exchanges (F010, BL008, BL009)', async () => {
    const b = await setupBusiness(app);
    const { burger, cola } = await catalogue(b);
    await b.till.post('/v1/end-of-day/' + b.deviceId + '/open', { float: 5000 }).expect(201);
    const sale = (await b.till.post('/v1/Transaction', { lines: [{ productId: burger.id, quantity: 2, discount: { mode: 'percentage', value: 10 } }] }).expect(201)).body;
    await b.till.post('/v1/transactions/' + sale.id + '/pay', { tenderTypeId: b.tender('Card'), amount: sale.total }).expect(200);
    expect(await stockOf(b, burger.id)).toBe(18);
    const lookup = (await b.till.get('/v1/Transaction/Barcode/' + sale.barcode.toLowerCase()).expect(200)).body;
    expect(lookup.items[0].refundableQuantity).toBe(2);
    const reasons = (await b.owner.get('/v1/RefundReason')).body as Array<{ id: string; returnToStock: boolean }>;
    const back = reasons.find((r) => r.returnToStock)!;
    // exchange: return 1 burger, buy 1 cola
    const ex = (
      await b.till
        .post('/v1/Transaction', { lines: [{ originalItemId: lookup.items[0].id, quantity: -1, refundReasonId: back.id }, { productId: cola.id, quantity: 1 }] })
        .expect(201)
    ).body;
    expect(ex.items[0].lineTotal).toBe(-900); // discounted price refunded
    expect(ex.total).toBe(-650);
    // partial refund tender then the rest
    await b.till.post('/v1/transactions/' + ex.id + '/pay', { tenderTypeId: b.tender('Cash'), amount: 1000 }).expect(400);
    const part = (await b.till.post('/v1/transactions/' + ex.id + '/pay', { tenderTypeId: b.tender('Cash'), amount: 400 }).expect(200)).body;
    expect(part.completed).toBe(false);
    const fin = (await b.till.post('/v1/transactions/' + ex.id + '/pay', { tenderTypeId: b.tender('Card'), amount: 250 }).expect(200)).body;
    expect(fin.completed).toBe(true);
    expect(await stockOf(b, burger.id)).toBe(19);
    // cannot refund more than remains
    await b.till.post('/v1/Transaction', { lines: [{ originalItemId: lookup.items[0].id, quantity: -2, refundReasonId: back.id }] }).expect(409);
    const again = (await b.till.get('/v1/Transaction/Barcode/' + sale.barcode).expect(200)).body;
    expect(again.items[0].refundableQuantity).toBe(1);
    // zero-net exchange still needs a tender (BL009)
    const zero = (
      await b.till.post('/v1/Transaction', { lines: [{ originalItemId: lookup.items[0].id, quantity: -1, refundReasonId: back.id }, { productId: burger.id, quantity: 1, discount: { mode: 'set_price', value: 900 } }] }).expect(201)
    ).body;
    expect(zero.total).toBe(0);
    expect(zero.status).toBe('open');
    const z = (await b.till.post('/v1/transactions/' + zero.id + '/pay', { tenderTypeId: b.tender('Cash'), amount: 0 }).expect(200)).body;
    expect(z.completed).toBe(true);
  });

  it('respects role refund limits and mandatory customer per device (BL054)', async () => {
    const b = await setupBusiness(app);
    const { burger } = await catalogue(b);
    await b.till.post('/v1/end-of-day/' + b.deviceId + '/open', { float: 0 }).expect(201);
    const role = (await b.owner.post('/v1/Role', { name: 'Limited', permissions: { canAccessTill: true, canRefundItems: true, maxRefundAmount: 500 } })).body;
    const s = (await b.owner.post('/v1/Staff', { name: 'Lim', roleId: role.id, pin: '4444' })).body;
    const lim = await staffLogin(app, b.deviceToken, s.id, '4444');
    const reasons = (await b.owner.get('/v1/RefundReason')).body;
    const r = (await lim.post('/v1/Transaction', { lines: [{ productId: burger.id, quantity: -1, refundReasonId: reasons[0].id }] }).expect(201)).body;
    await lim.post('/v1/transactions/' + r.id + '/pay', { tenderTypeId: b.tender('Cash'), amount: 1000 }).expect(403);

    await b.owner.put('/v1/Device/' + b.deviceId, { mandatoryCustomer: true }).expect(200);
    const t = (await b.till.post('/v1/Transaction', { lines: [{ productId: burger.id, quantity: 1 }] }).expect(201)).body;
    await b.till.post('/v1/transactions/' + t.id + '/pay', { tenderTypeId: b.tender('Cash'), amount: 1000 }).expect(400);
    const cust = (await b.owner.post('/v1/Customer', { forename: 'Ann' })).body;
    await b.till.put('/v1/Transaction/' + t.id, { customerId: cust.id, lines: [{ id: t.items[0].id, quantity: 1 }] }).expect(200);
    await b.till.post('/v1/transactions/' + t.id + '/pay', { tenderTypeId: b.tender('Cash'), amount: 1000 }).expect(200);
  });

  it('modifiers with min/max selections priced as child lines (F075)', async () => {
    const b = await setupBusiness(app);
    const { burger, cola } = await catalogue(b);
    await b.till.post('/v1/end-of-day/' + b.deviceId + '/open', { float: 0 }).expect(201);
    const g = (
      await b.owner
        .post('/v1/MultipleChoiceGroup', {
          name: 'Cooking',
          minSelection: 1,
          maxSelection: 2,
          options: [{ name: 'Rare', salePrice: 0 }, { name: 'Cheese', salePrice: 100 }, { name: 'Side cola', salePrice: 150, productId: cola.id }],
        })
        .expect(201)
    ).body;
    expect(g.options[0].id).toBeDefined();
    await b.owner.post('/v1/MultipleChoiceGroup', { name: 'Bad', minSelection: 3, maxSelection: 1 }).expect(400);
    await b.owner.post('/v1/Product/' + burger.id + '/MultipleChoiceGroups', { groupIds: [g.id] }).expect(200);
    await b.till.post('/v1/Transaction', { lines: [{ productId: burger.id, quantity: 1 }] }).expect(400);
    const all3 = g.options.map((o: { id: string }) => ({ groupId: g.id, optionId: o.id }));
    await b.till.post('/v1/Transaction', { lines: [{ productId: burger.id, quantity: 1, options: all3 }] }).expect(400);
    const t = (await b.till.post('/v1/Transaction', { lines: [{ productId: burger.id, quantity: 2, options: all3.slice(1) }] }).expect(201)).body;
    expect(t.total).toBe(2 * (1000 + 100 + 150));
    expect(t.items.filter((i: { parentItemId: string | null }) => i.parentItemId)).toHaveLength(2);
    await b.till.post('/v1/transactions/' + t.id + '/pay', { tenderTypeId: b.tender('Card'), amount: t.total }).expect(200);
    // option product stock tracked
    expect(await stockOf(b, cola.id)).toBe(48);
  });

  it('holds and clears transactions, and checks permissions', async () => {
    const b = await setupBusiness(app);
    const { cola } = await catalogue(b);
    await b.till.post('/v1/end-of-day/' + b.deviceId + '/open', { float: 0 }).expect(201);
    const t = (await b.till.post('/v1/Transaction', { lines: [{ productId: cola.id, quantity: 1 }], action: 'hold' }).expect(201)).body;
    expect(t.status).toBe('held');
    const held = (await b.owner.get('/v1/Transaction?status=held').expect(200)).body;
    expect(held.items.map((x: { id: string }) => x.id)).toContain(t.id);
    await b.till.del('/v1/Transaction/' + t.id).expect(200);
    expect((await b.till.get('/v1/Transaction/' + t.id)).body.status).toBe('cancelled');
    // Back Office user tokens cannot ring sales
    await b.owner.post('/v1/Transaction', { lines: [{ productId: cola.id, quantity: 1 }] }).expect(403);
  });
});
