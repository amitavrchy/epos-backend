import type { INestApplication } from '@nestjs/common';
import { createApp, setupBusiness, staffLogin } from './helpers.js';

describe('Phase 1 cash management, stock, hospitality, reporting and sync', () => {
  let app: INestApplication;
  beforeAll(async () => {
    app = await createApp();
  }, 60000);
  afterAll(async () => {
    await app?.close();
  });

  it('float, float adjustments, petty cash, no sale and End of Day (F035, F038, F039)', async () => {
    const b = await setupBusiness(app);
    const cola = (await b.owner.post('/v1/Product', { name: 'Cola', salePrice: 250 }).expect(201)).body;
    const open = (await b.till.post('/v1/end-of-day/' + b.deviceId + '/open', { float: 10000 }).expect(201)).body;
    expect(open.status).toBe('open');
    await b.till.post('/v1/end-of-day/' + b.deviceId + '/open', { float: 10000 }).expect(409);
    const reasons = (await b.owner.get('/v1/CashReason').expect(200)).body as Array<{ id: string; kind: string }>;
    const ns = (await b.till.post('/v1/end-of-day/' + b.deviceId + '/no-sale', { reasonId: reasons.find((r) => r.kind === 'no_sale')!.id }).expect(201)).body;
    expect(ns.openDrawer).toBe(true);
    await b.till.post('/v1/end-of-day/' + b.deviceId + '/no-sale', { reasonId: reasons.find((r) => r.kind === 'petty_cash')!.id }).expect(400);
    await b.till.post('/v1/end-of-day/' + b.deviceId + '/petty-cash', { amount: 500, reasonId: reasons.find((r) => r.kind === 'petty_cash')!.id, note: 'milk' }).expect(201);
    await b.till.post('/v1/end-of-day/' + b.deviceId + '/float-adjust', { amount: 2000, reasonId: reasons.find((r) => r.kind === 'float_adjust')!.id }).expect(201);
    await b.till.post('/v1/end-of-day/' + b.deviceId + '/float-adjust', { amount: 0 }).expect(400);
    // sales: cash 500 + card 250
    const t1 = (await b.till.post('/v1/Transaction', { lines: [{ productId: cola.id, quantity: 2 }] }).expect(201)).body;
    await b.till.post('/v1/transactions/' + t1.id + '/pay', { tenderTypeId: b.tender('Cash'), amount: 1000 }).expect(200);
    const t2 = (await b.till.post('/v1/Transaction', { lines: [{ productId: cola.id, quantity: 1 }] }).expect(201)).body;
    await b.till.post('/v1/transactions/' + t2.id + '/pay', { tenderTypeId: b.tender('Card'), amount: 250 }).expect(200);
    await b.till.post('/v1/Transaction', { lines: [{ productId: cola.id, quantity: 1 }], action: 'hold' }).expect(201);

    const sum = (await b.till.get('/v1/end-of-day/' + b.deviceId + '/summary').expect(200)).body;
    expect(sum.expectedCash).toBe(10000 + 500 + 2000 - 500);
    expect(sum.transactionCount).toBe(2);
    expect(sum.noSales).toBe(1);
    expect(sum.checklist.heldTransactions).toBe(1);
    // blind EOD for roles without canSeeEndOfDayReport (BL027)
    const blindRole = (await b.owner.post('/v1/Role', { name: 'Closer', permissions: { canAccessTill: true, canRunEndOfDay: true } })).body;
    const closerStaff = (await b.owner.post('/v1/Staff', { name: 'Closer', roleId: blindRole.id, pin: '5555' })).body;
    const closer = await staffLogin(app, b.deviceToken, closerStaff.id, '5555');
    const blind = (await closer.get('/v1/end-of-day/' + b.deviceId + '/summary').expect(200)).body;
    expect(blind.expectedCash).toBeUndefined();

    const closed = (await b.till.post('/v1/end-of-day/' + b.deviceId + '/close', { counted: { [b.tender('Cash')]: 11900 }, notes: 'short 1.00' }).expect(200)).body;
    expect(closed.status).toBe('closed');
    expect(closed.expectedCash).toBe(12000);
    expect(closed.countedCash).toBe(11900);
    expect(closed.variance).toBe(-100);
    // completed EOD cannot be edited / closed again (BL029); new day needs a float (BL025)
    await b.till.post('/v1/end-of-day/' + b.deviceId + '/close', { counted: {} }).expect(409);
    expect((await b.till.get('/v1/end-of-day/' + b.deviceId + '/current')).body.needsFloat).toBe(true);
    const eods = (await b.owner.get('/v1/EndOfDay').expect(200)).body;
    expect(eods[0].report.tenders.find((t: { classification: string }) => t.classification === 'cash').variance).toBe(-100);
    const banking = (await b.owner.get('/v1/reports/petty-cash?from=2000-01-01').expect(200)).body;
    expect(banking.items[0].amount).toBe(-500);
    expect((await b.owner.get('/v1/reports/float-adjustments?from=2000-01-01')).body.items).toHaveLength(1);
    // staff cannot operate another device's till
    await b.till.post('/v1/end-of-day/00000000-0000-4000-8000-000000000000/open', { float: 0 }).expect(403);
  });

  it('stock levels, adjustments and stock takes (F089, F090, F091)', async () => {
    const b = await setupBusiness(app);
    const cat = (await b.owner.post('/v1/Category', { name: 'Beer', isWet: true })).body;
    const sup = (await b.owner.post('/v1/Supplier', { name: 'Brewery' })).body;
    const ale = (await b.owner.post('/v1/Product', { name: 'Ale', salePrice: 450, costPrice: 150, categoryId: cat.id, supplierId: sup.id, barcode: '111' })).body;
    const lager = (await b.owner.post('/v1/Product', { name: 'Lager', salePrice: 400, costPrice: 120, categoryId: cat.id, barcode: '222' })).body;
    await b.owner.post('/v1/Inventory/' + ale.id + '/Update', { mode: 'add', quantity: 1.5 }).expect(400); // BL046
    await b.owner.post('/v1/Inventory/' + ale.id + '/Update', { mode: 'add', quantity: 24, reason: 'Delivery', minStock: 30, maxStock: 100, alerts: true }).expect(200);
    await b.owner.post('/v1/Inventory/' + lager.id + '/Update', { mode: 'set', quantity: 40 }).expect(200);
    const levels = (await b.owner.get('/v1/Inventory/stocks?locationId=' + b.locationId).expect(200)).body;
    const aleRow = levels.items.find((i: { productId: string }) => i.productId === ale.id);
    expect(aleRow.currentStock).toBe(24);
    expect(aleRow.isLow).toBe(true);
    expect((await b.owner.get('/v1/Inventory/stocks?lowOnly=true')).body.items).toHaveLength(1);
    // cashier cannot adjust (Admin only)
    const roles = (await b.owner.get('/v1/Role')).body;
    const s = (await b.owner.post('/v1/Staff', { name: 'C', roleId: roles.find((r: { name: string }) => r.name.startsWith('Cashier')).id, pin: '6666' })).body;
    const cashier = await staffLogin(app, b.deviceToken, s.id, '6666');
    await cashier.post('/v1/Inventory/' + ale.id + '/Update', { mode: 'add', quantity: 1 }).expect(403);
    // stock take: cashier needs a filter (no unrestricted)
    await cashier.post('/v1/StockTake', {}).expect(400);
    const st = (await b.owner.post('/v1/StockTake', { categoryId: cat.id, note: 'monthly' }).expect(201)).body;
    expect(st.items).toHaveLength(2);
    await b.owner.post('/v1/StockTake', { categoryId: cat.id }).expect(409);
    await b.owner.put('/v1/StockTake/' + st.id + '/items', { items: [{ barcode: '111', quantity: 10, mode: 'add' }] }).expect(200);
    const counted = (await b.owner.put('/v1/StockTake/' + st.id + '/items', { items: [{ barcode: '111', quantity: 10, mode: 'add' }, { productId: lager.id, quantity: 38, mode: 'set' }] }).expect(200)).body;
    const aleItem = counted.items.find((i: { productId: string }) => i.productId === ale.id);
    expect(aleItem.counted).toBe(20);
    expect(aleItem.variance).toBe(-4);
    expect(counted.totals.varianceValue).toBe(-4 * 150 + -2 * 120);
    const done = (await b.owner.post('/v1/StockTake/' + st.id + '/complete').expect(200)).body;
    expect(done.status).toBe('completed');
    await b.owner.put('/v1/StockTake/' + st.id + '/items', { items: [{ barcode: '111', quantity: 1 }] }).expect(409);
    const ev = (await b.owner.get('/v1/ProductStockEvent?productId=' + ale.id).expect(200)).body;
    expect(ev.map((e: { reason: string }) => e.reason)).toEqual(['stock_take', 'adjustment']);
    expect(ev[0].stockAfter).toBe(20);
  });

  it('tabs, table plan, order to table with kitchen routing, print bill (F018, F106, F107, F108, F119)', async () => {
    const b = await setupBusiness(app);
    const channels = (await b.owner.get('/v1/OrderChannel')).body as Array<{ id: string; name: string }>;
    const kitchen = channels.find((c) => c.name === 'Kitchen')!.id;
    const bar = channels.find((c) => c.name === 'Bar')!.id;
    const food = (await b.owner.post('/v1/Category', { name: 'Mains', orderChannelIds: [kitchen] })).body;
    const both = (await b.owner.post('/v1/Category', { name: 'Platters', orderChannelIds: [kitchen, bar] })).body;
    const drinks = (await b.owner.post('/v1/Category', { name: 'Drinks', orderChannelIds: [bar] })).body;
    const steak = (await b.owner.post('/v1/Product', { name: 'Steak', salePrice: 2200, categoryId: food.id })).body;
    const platter = (await b.owner.post('/v1/Product', { name: 'Sharing platter', salePrice: 1800, categoryId: both.id })).body;
    const wine = (await b.owner.post('/v1/Product', { name: 'Wine', salePrice: 650, categoryId: drinks.id })).body;
    const area = (await b.owner.post('/v1/TablePlan/SeatingAreas', { name: 'Restaurant', locationId: b.locationId }).expect(201)).body;
    const t1 = (await b.owner.post('/v1/TablePlan/SeatingTables', { name: 'T1', seatingAreaId: area.id, shape: 'circle', seats: 4, posX: 100, posY: 80 }).expect(201)).body;
    await b.owner.post('/v1/TablePlan/SeatingTables', { name: 'Bad', seatingAreaId: area.id, shape: 'triangle' }).expect(400);
    await b.till.post('/v1/TablePlan/SeatingAreas', { name: 'Till edit', locationId: b.locationId }).expect(201); // manager has BO access
    await b.till.post('/v1/end-of-day/' + b.deviceId + '/open', { float: 0 }).expect(201);

    const order = (
      await b.till
        .post('/v1/Transaction', { tableId: t1.id, covers: 3, lines: [{ productId: steak.id, quantity: 2, notes: 'medium rare' }, { productId: platter.id, quantity: 1 }, { productId: wine.id, quantity: 1 }], action: 'order' })
        .expect(201)
    ).body;
    expect(order.status).toBe('ordered');
    expect(order.ticketNumber).toBe('A001');
    // multiple channels on one order -> separate tickets per channel (BL067)
    expect(order.tickets.map((t: { channelName: string }) => t.channelName).sort()).toEqual(['Bar', 'Kitchen']);
    const kt = order.tickets.find((t: { channelName: string }) => t.channelName === 'Kitchen');
    expect(kt.payload.items.map((i: { name: string }) => i.name)).toEqual(['Steak', 'Sharing platter']);
    expect(kt.payload.items[0].note).toBe('medium rare');
    expect(kt.payload.table).toBe('T1');
    // table is locked to this order
    await b.till.post('/v1/Transaction', { tableId: t1.id, lines: [{ productId: wine.id, quantity: 1 }] }).expect(409);
    const plan = (await b.till.get('/v1/TablePlan').expect(200)).body;
    const planTable = plan.seatingAreas[0].tables.find((t: { id: string }) => t.id === t1.id);
    expect(planTable.status).toBe('occupied');
    // add a round to the table later
    const onTable = (await b.till.get('/v1/Transaction/Table/' + t1.id).expect(200)).body;
    const more = (
      await b.till
        .put('/v1/Transaction/' + onTable.id, { lines: [...onTable.items.filter((i: { parentItemId: string | null }) => !i.parentItemId).map((i: { id: string; quantity: number }) => ({ id: i.id, quantity: i.quantity })), { productId: wine.id, quantity: 2 }], action: 'order' })
        .expect(200)
    ).body;
    expect(more.tickets).toHaveLength(1);
    expect(more.tickets[0].payload.items[0]).toMatchObject({ name: 'Wine', quantity: 2 });
    // dining option cannot change after ordering
    await b.till.put('/v1/Transaction/' + onTable.id, { diningOption: 'take_away', lines: more.items.filter((i: { parentItemId: string | null }) => !i.parentItemId).map((i: { id: string; quantity: number }) => ({ id: i.id, quantity: i.quantity })) }).expect(409);
    // print bill before payment; receipt not yet
    const bill = (await b.till.post('/v1/Transaction/' + onTable.id + '/print', { kind: 'bill' }).expect(200)).body;
    expect(bill.title).toBe('BILL');
    expect(bill.total).toBe(more.total / 100);
    await b.till.get('/v1/Transaction/' + onTable.id + '/receipt').expect(400);
    const kds = (await b.till.get('/v1/kitchen/tickets?status=pending').expect(200)).body;
    expect(kds.length).toBe(3);
    await b.till.patch('/v1/kitchen/tickets/' + kds[0].id, { status: 'bumped' }).expect(200);
    await b.till.post('/v1/transactions/' + onTable.id + '/pay', { tenderTypeId: b.tender('Card'), amount: more.total }).expect(200);
    expect((await b.till.get('/v1/TablePlan')).body.seatingAreas[0].tables.find((t: { id: string }) => t.id === t1.id).status).toBe('free');

    // tabs (BL057)
    await b.owner.put('/v1/Location/' + b.locationId, { tabSpendLimit: 2000 }).expect(200);
    const tab = (await b.till.post('/v1/Transaction', { tabNumber: 7, tabName: 'Jo', lines: [{ productId: wine.id, quantity: 1 }] }).expect(201)).body;
    expect(tab.status).toBe('held');
    expect(tab.tabSpendLimit).toBe(2000);
    await b.till.post('/v1/Transaction', { tabNumber: 7, lines: [{ productId: wine.id, quantity: 1 }] }).expect(409);
    await b.till.post('/v1/Transaction', { tabNumber: 21, lines: [{ productId: wine.id, quantity: 1 }] }).expect(400);
    const over = await b.till.put('/v1/Transaction/' + tab.id, { lines: [{ id: tab.items[0].id, quantity: 1 }, { productId: wine.id, quantity: 3 }] }).expect(409);
    expect(over.body.code).toBe('TAB_LIMIT');
    const raised = (await b.till.put('/v1/Transaction/' + tab.id, { tabSpendLimit: 5000, lines: [{ id: tab.items[0].id, quantity: 1 }, { productId: wine.id, quantity: 3 }] }).expect(200)).body;
    expect(raised.total).toBe(2600);
    const tabs = (await b.till.get('/v1/Transaction/AssignedTabs').expect(200)).body;
    expect(tabs.map((t: { tabNumber: number }) => t.tabNumber)).toContain(7);
  });

  it('reports: dashboard, transactions, sales by dimension, banking and CSV export (F145-F148)', async () => {
    const b = await setupBusiness(app);
    const cat = (await b.owner.post('/v1/Category', { name: 'Coffee' })).body;
    const latte = (await b.owner.post('/v1/Product', { name: 'Latte', salePrice: 340, costPrice: 80, categoryId: cat.id })).body;
    const cake = (await b.owner.post('/v1/Product', { name: 'Cake', salePrice: 400, costPrice: 150 })).body;
    await b.till.post('/v1/end-of-day/' + b.deviceId + '/open', { float: 0 }).expect(201);
    for (const [lines, tender] of [
      [[{ productId: latte.id, quantity: 2 }], 'Cash'],
      [[{ productId: latte.id, quantity: 1 }, { productId: cake.id, quantity: 1 }], 'Card'],
    ] as const) {
      const t = (await b.till.post('/v1/Transaction', { lines }).expect(201)).body;
      await b.till.post('/v1/transactions/' + t.id + '/pay', { tenderTypeId: b.tender(tender), amount: t.total }).expect(200);
    }
    const from = new Date(Date.now() - 3600_000).toISOString();
    const dash = (await b.owner.get('/v1/reports/dashboard?from=' + from).expect(200)).body;
    expect(dash.current.transactions).toBe(2);
    expect(dash.current.netSales).toBe(1420);
    expect(dash.current.averageTransaction).toBe(710);
    expect(dash.topProducts[0].label).toBe('Latte');
    expect(dash.tenders).toHaveLength(2);
    const byProduct = (await b.owner.get('/v1/reports/products?from=' + from).expect(200)).body;
    const lat = byProduct.items.find((i: { label: string }) => i.label === 'Latte');
    expect(lat.quantity).toBe(3);
    expect(lat.sales).toBe(1020);
    expect(lat.cost).toBe(240);
    expect(byProduct.totals.sales).toBe(1420);
    const byCat = (await b.owner.get('/v1/reports/categories?from=' + from).expect(200)).body;
    expect(byCat.items.map((i: { label: string }) => i.label).sort()).toEqual(['Coffee', 'No category']);
    for (const key of ['employees', 'locations', 'devices', 'dining-options', 'eat-in-eat-out', 'wet-dry', 'time-intervals', 'time-period', 'suppliers', 'brands', 'customer-types', 'size', 'modifiers', 'covers', 'time-comparison', 'tenders', 'end-of-day', 'voids', 'discounts', 'refunds', 'ordered-products', 'sales-summary']) {
      await b.owner.get('/v1/reports/' + key + '?from=' + from).expect(200);
    }
    await b.owner.get('/v1/reports/not-a-report').expect(400);
    const csv = await b.owner.get('/v1/reports/products?format=csv&from=' + from).expect(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.text.split('\n')[0]).toContain('label');
    const completed = (await b.owner.get('/v1/Transaction?status=completed').expect(200)).body;
    expect(completed.total).toBe(2);
    // cashier cannot read reports
    const roles = (await b.owner.get('/v1/Role')).body;
    const s = (await b.owner.post('/v1/Staff', { name: 'R', roleId: roles.find((r: { name: string }) => r.name.startsWith('Cashier')).id, pin: '7777' })).body;
    const cashier = await staffLogin(app, b.deviceToken, s.id, '7777');
    await cashier.get('/v1/reports/dashboard').expect(403);
  });

  it('cloud sync pull and idempotent offline push (F142)', async () => {
    const b = await setupBusiness(app);
    const p = (await b.owner.post('/v1/Product', { name: 'Tea', salePrice: 200 })).body;
    const pull = (await b.device.get('/v1/sync/pull').expect(200)).body;
    expect(pull.products.map((x: { id: string }) => x.id)).toContain(p.id);
    expect(pull.tenderTypes.length).toBeGreaterThan(0);
    expect(pull.device.id).toBe(b.deviceId);
    expect(pull.device.boundFingerprint).toBeUndefined();
    expect(pull.staff.length).toBe(1);
    await b.till.post('/v1/end-of-day/' + b.deviceId + '/open', { float: 0 }).expect(201);
    const offline = { clientRef: 'offline-1', lines: [{ productId: p.id, quantity: 2 }], tenders: [{ tenderTypeId: b.tender('Cash'), amount: 500 }] };
    const r1 = (await b.till.post('/v1/sync/push', { transactions: [offline, { clientRef: 'bad', lines: [{ productId: '00000000-0000-4000-8000-000000000000', quantity: 1 }], tenders: [] }] }).expect(200)).body;
    expect(r1.results[0].status).toBe('synced');
    expect(r1.results[1].status).toBe('error');
    const r2 = (await b.till.post('/v1/sync/push', { transactions: [offline] }).expect(200)).body;
    expect(r2.results[0].status).toBe('duplicate');
    const txn = (await b.till.get('/v1/Transaction/' + r1.results[0].id).expect(200)).body;
    expect(txn.status).toBe('completed');
    expect(txn.changeGiven).toBe(100);
    expect(txn.tenders).toHaveLength(1);
  });

  it('peripherals and printers are stored per business (F175)', async () => {
    const b = await setupBusiness(app);
    const other = await setupBusiness(app);
    await b.till.put('/v1/peripherals/receipt-1', { name: 'Front printer', type: 'receipt-printer', driver: 'escpos-pos80', connection: { kind: 'tcp', host: '192.168.1.50', port: 9100 } }).expect(200);
    expect((await b.till.get('/v1/peripherals').expect(200)).body).toHaveLength(1);
    expect((await other.till.get('/v1/peripherals').expect(200)).body).toHaveLength(0);
    await b.till.put('/v1/peripherals/x', { name: 'Bad', type: 'toaster', connection: { kind: 'tcp' } }).expect(400);
    const channels = (await b.owner.get('/v1/OrderChannel')).body;
    const pr = (
      await b.till
        .post('/v1/Printer', { name: 'Kitchen printer', locationId: b.locationId, role: 'order', connectionType: 'ethernet', ipAddress: '192.168.1.60', port: 9100, channels: [{ channelId: channels[0].id, copies: 2 }] })
        .expect(201)
    ).body;
    expect(pr.channels[0].copies).toBe(2);
    await b.till.post('/v1/Printer', { name: 'Bad', locationId: b.locationId, channels: [{ channelId: channels[0].id, copies: 9 }] }).expect(400);
    expect((await b.device.get('/v1/sync/pull')).body.printers).toHaveLength(1);
  });
});
