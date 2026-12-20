import type { INestApplication } from '@nestjs/common';
import { createApp, setupBusiness } from './helpers.js';

type Biz = Awaited<ReturnType<typeof setupBusiness>>;

async function setup(b: Biz) {
  const channels = (await b.owner.get('/v1/OrderChannel').expect(200)).body as Array<{ id: string; name: string }>;
  const kitchen = channels.find((c) => c.name === 'Kitchen')!.id;
  const courses = (await b.owner.get('/v1/Course').expect(200)).body as Array<{ id: string; name: string }>;
  const mains = courses[courses.length > 1 ? 1 : 0];
  const food = (await b.owner.post('/v1/Category', { name: 'Food', orderChannelIds: [kitchen], courseId: mains.id }).expect(201)).body;
  const burger = (await b.owner.post('/v1/Product', { name: 'Burger', salePrice: 1000, categoryId: food.id }).expect(201)).body;
  const water = (await b.owner.post('/v1/Product', { name: 'Water', salePrice: 200, isTaxExemptable: true }).expect(201)).body;
  await b.till.post('/v1/end-of-day/' + b.deviceId + '/open', { float: 5000 }).expect(201);
  const area = (await b.owner.post('/v1/TablePlan/SeatingAreas', { name: 'Main', locationId: b.locationId }).expect(201)).body;
  const t1 = (await b.owner.post('/v1/TablePlan/SeatingTables', { name: 'T1', seatingAreaId: area.id, seats: 4 }).expect(201)).body;
  const t2 = (await b.owner.post('/v1/TablePlan/SeatingTables', { name: 'T2', seatingAreaId: area.id, seats: 4 }).expect(201)).body;
  return { kitchen, mains, food, burger, water, t1, t2 };
}

describe('Phase 2: till extras and hospitality', () => {
  let app: INestApplication;
  beforeAll(async () => {
    app = await createApp();
  }, 60000);
  afterAll(async () => {
    await app?.close();
  });

  it('sells misc products with permission and a custom price (F006)', async () => {
    const b = await setupBusiness(app);
    await setup(b);
    const t = (await b.till.post('/v1/Transaction', { lines: [{ quantity: 2, misc: { name: 'Gift wrap', unitPrice: 150 } }] }).expect(201)).body;
    expect(t.total).toBe(300);
    expect(t.items[0].isMisc).toBe(true);
    expect(t.items[0].productId).toBeNull();
    await b.till.post('/v1/Transaction', { lines: [{ quantity: 1, misc: { name: '', unitPrice: 1 } }] }).expect(400);
  });

  it('sells tax exemptable products without tax on tax exempt sales (F030)', async () => {
    const b = await setupBusiness(app);
    const { burger, water } = await setup(b);
    const t = (await b.till.post('/v1/Transaction', { taxExempt: true, lines: [{ productId: burger.id, quantity: 1 }, { productId: water.id, quantity: 1 }] }).expect(201)).body;
    expect(t.taxExempt).toBe(true);
    expect(t.taxTotal).toBe(167); // only the burger is taxed (1000 inc 20%)
    const off = (await b.till.put('/v1/Transaction/' + t.id, { taxExempt: false, lines: t.items.map((i: { id: string; quantity: number }) => ({ id: i.id, quantity: i.quantity })) }).expect(200)).body;
    expect(off.taxTotal).toBe(167 + 33);
  });

  it("blocks 86'd products and lists them in the sync bundle (F086)", async () => {
    const b = await setupBusiness(app);
    const { burger } = await setup(b);
    await b.till.put('/v1/ProductAvailability/' + burger.id, { available: false }).expect(200);
    const pull = (await b.device.get('/v1/sync/pull').expect(200)).body;
    expect(pull.unavailableProductIds).toContain(burger.id);
    const res = await b.till.post('/v1/Transaction', { lines: [{ productId: burger.id, quantity: 1 }] }).expect(409);
    expect(res.body.code).toBe('PRODUCT_86');
    await b.till.put('/v1/ProductAvailability/' + burger.id, { available: true }).expect(200);
    await b.till.post('/v1/Transaction', { lines: [{ productId: burger.id, quantity: 1 }] }).expect(201);
  });

  it('duplicates products and serves note presets (F070, F076)', async () => {
    const b = await setupBusiness(app);
    const { burger, food } = await setup(b);
    const copy = (await b.owner.post('/v1/Product/' + burger.id + '/Duplicate').expect(201)).body;
    expect(copy.name).toBe('Burger (copy)');
    const p = (await b.owner.get('/v1/Product/' + copy.id).expect(200)).body;
    expect(p.salePrice).toBe(1000);
    expect(p.barcode).toBeNull();
    await b.owner.post('/v1/NotePreset', { name: 'No onions', categoryIds: [food.id] }).expect(201);
    await b.owner.post('/v1/NotePreset', { name: 'Bad', categoryIds: ['00000000-0000-0000-0000-000000000000'] }).expect(400);
    const pull = (await b.device.get('/v1/sync/pull').expect(200)).body;
    expect(pull.notePresets.map((n: { name: string }) => n.name)).toEqual(['No onions']);
    // quick add from the till (F082)
    const added = (await b.till.post('/v1/Product/FromTill', { name: 'Special', salePrice: 650, categoryId: food.id, barcode: '999001' }).expect(201)).body;
    expect(added.salePrice).toBe(650);
    expect(added.saleTaxGroupId).toBeTruthy();
    await b.till.post('/v1/Product/FromTill', { name: 'Dup', salePrice: 1, barcode: '999001' }).expect(400);
    const t = (await b.till.post('/v1/Transaction', { lines: [{ productId: added.id, quantity: 1 }] }).expect(201)).body;
    expect(t.total).toBe(650);
  });

  it('adds a service charge from the covers threshold, removable with permission (F115)', async () => {
    const b = await setupBusiness(app);
    const { burger, t1 } = await setup(b);
    await b.owner.put('/v1/CompanyDetails', { serviceChargePercentage: 12.5, serviceChargeCoversThreshold: 4 }).expect(200);
    const small = (await b.till.post('/v1/Transaction', { covers: 2, lines: [{ productId: burger.id, quantity: 2 }] }).expect(201)).body;
    expect(small.serviceCharge).toBe(0);
    const big = (await b.till.post('/v1/Transaction', { tableId: t1.id, covers: 4, lines: [{ productId: burger.id, quantity: 2 }] }).expect(201)).body;
    expect(big.serviceCharge).toBe(250);
    expect(big.total).toBe(2250);
    const bill = (await b.till.get('/v1/Transaction/' + big.id + '/receipt?kind=bill&split=3').expect(200)).body;
    expect(bill.serviceCharge).toBe(2.5);
    expect(bill.footerLines[0]).toBe('Split 3 ways: £7.50 each');
    const off = (await b.till.put('/v1/Transaction/' + big.id, { serviceChargeDisabled: true, lines: big.items.map((i: { id: string; quantity: number }) => ({ id: i.id, quantity: i.quantity })) }).expect(200)).body;
    expect(off.total).toBe(2000);
    const paid = (await b.till.post('/v1/transactions/' + big.id + '/pay', { tenderTypeId: b.tender('Cash'), amount: 2000 }).expect(200)).body;
    expect(paid.completed).toBe(true);
  });

  it('moves and merges tables, moving part quantities and covers (F111)', async () => {
    const b = await setupBusiness(app);
    const { burger, water, t1, t2 } = await setup(b);
    const a = (await b.till.post('/v1/Transaction', { tableId: t1.id, covers: 4, lines: [{ productId: burger.id, quantity: 3 }, { productId: water.id, quantity: 1 }], action: 'order' }).expect(201)).body;
    // move one burger and 2 covers to free table T2 -> new transaction
    const burgerLine = a.items.find((i: { name: string }) => i.name === 'Burger')
    const moved = (await b.till.post('/v1/transactions/' + a.id + '/move', { tableId: t2.id, items: [{ itemId: burgerLine.id, quantity: 1 }], covers: 2 }).expect(200)).body;
    expect(moved.id).not.toBe(a.id);
    expect(moved.tableId).toBe(t2.id);
    expect(moved.total).toBe(1000);
    expect(moved.covers).toBe(2);
    expect(moved.status).toBe('ordered');
    const left = (await b.till.get('/v1/Transaction/' + a.id).expect(200)).body;
    expect(left.total).toBe(2200);
    expect(left.covers).toBe(2);
    // merge the rest of T1 into T2
    const merged = (await b.till.post('/v1/transactions/' + a.id + '/move', { tableId: t2.id }).expect(200)).body;
    expect(merged.id).toBe(moved.id);
    expect(merged.total).toBe(3200);
    expect(merged.covers).toBe(4);
    expect((await b.till.get('/v1/Transaction/' + a.id).expect(200)).body.status).toBe('cancelled');
    // move the whole order to a free tab
    const toTab = (await b.till.post('/v1/transactions/' + merged.id + '/move', { tabNumber: 7 }).expect(200)).body;
    expect(toTab.tabNumber).toBe(7);
    expect(toTab.tableId).toBeNull();
    await b.till.post('/v1/transactions/' + merged.id + '/pay', { tenderTypeId: b.tender('Card'), amount: 100 }).expect(200);
    await b.till.post('/v1/transactions/' + merged.id + '/move', { tabNumber: 8 }).expect(409);
  });

  it('fires courses and sets service stages (F088, F112)', async () => {
    const b = await setupBusiness(app);
    const { burger, t1, mains } = await setup(b);
    const stage = (await b.owner.post('/v1/ServiceStage', { name: 'Mains served', colour: '#2E9E5B', alertMinutes: 20 }).expect(201)).body;
    const t = (await b.till.post('/v1/Transaction', { tableId: t1.id, lines: [{ productId: burger.id, quantity: 2 }], action: 'order' }).expect(201)).body;
    expect(t.items[0].courseId).toBe(mains.id);
    const fired = (await b.till.post('/v1/transactions/' + t.id + '/fire-course', { courseId: mains.id }).expect(200)).body;
    expect(fired.tickets).toHaveLength(1);
    expect(fired.tickets[0].kind).toBe('fire');
    expect(fired.tickets[0].payload.notes).toBe('FIRE COURSE: ' + mains.name);
    await b.till.post('/v1/transactions/' + t.id + '/fire-course', { courseId: mains.id }).expect(409);
    const staged = (await b.till.post('/v1/transactions/' + t.id + '/stage', { stageId: stage.id }).expect(200)).body;
    expect(staged.serviceStageId).toBe(stage.id);
    expect(staged.serviceStageAt).toBeTruthy();
  });

  it('locks an unsaved basket to its staff member (F109) and logs in by swipe card (F185)', async () => {
    const b = await setupBusiness(app);
    const { burger } = await setup(b);
    const roles = (await b.owner.get('/v1/Role').expect(200)).body as Array<{ id: string; name: string }>;
    const cashier = roles.find((r) => r.name.startsWith('Cashier'))!;
    const s = (await b.owner.post('/v1/Staff', { name: 'Sam', roleId: cashier.id, pin: '4321', swipeCard: 'CARD-0042', showAtAllLocations: true }).expect(201)).body;
    const card = await b.device.post('/v1/auth/staff-card', { cardNumber: 'CARD-0042' }).expect(200);
    expect(card.body.staff.id).toBe(s.id);
    await b.device.post('/v1/auth/staff-card', { cardNumber: 'CARD-9999' }).expect(401);
    const t = (await b.till.post('/v1/Transaction', { lines: [{ productId: burger.id, quantity: 1 }] }).expect(201)).body;
    const { api } = await import('./helpers.js');
    const sam = api(app, card.body.accessToken);
    const res = await sam.put('/v1/Transaction/' + t.id, { lines: [{ id: t.items[0].id, quantity: 2 }] }).expect(409);
    expect(res.body.code).toBe('LOCKED');
    // manager override (F137): approver must hold the permission; approval is audited
    await b.device.post('/v1/auth/staff-card', { cardNumber: 'CARD-0042', override: { permission: 'canVoidItems', action: 'void' } }).expect(403);
    const mgr = await b.device.post('/v1/auth/staff-pin', { staffId: b.managerStaffId, pin: '1234', override: { permission: 'canVoidItems', action: 'void ordered items', forStaffId: s.id } }).expect(200);
    expect(mgr.body.permissions.canVoidItems).toBe(true);
    const audit = (await b.owner.get('/v1/audit?action=manager.override').expect(200)).body;
    const rows = Array.isArray(audit) ? audit : audit.items;
    expect(rows.some((r: { action: string }) => r.action === 'manager.override')).toBe(true);
  });
});
