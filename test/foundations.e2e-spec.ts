import type { INestApplication } from '@nestjs/common';
import { api, createApp, setupBusiness } from './helpers.js';

describe('Phase 0 foundations: auth, tenancy, RBAC, catalogue & settings', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await createApp();
  }, 60000);
  afterAll(async () => {
    await app?.close();
  });

  it('health is public and reports the database', async () => {
    const res = await api(app).get('/health').expect(200);
    expect(res.body.database.connected).toBe(true);
    expect(res.body.database.migrated).toBe(true);
  });

  it('rejects requests without a token', async () => {
    await api(app).get('/v1/Product').expect(401);
    await api(app, 'garbage').get('/v1/Product').expect(401);
  });

  it('registers, logs in, refreshes and returns me', async () => {
    const reg = await api(app).post('/v1/auth/register', { businessName: 'Corner Cafe', email: 'Cafe' + Date.now() + '@Example.com', password: 'secret123' }).expect(201);
    expect(reg.body.defaults.deviceId).toBeDefined();
    await api(app).post('/v1/auth/register', { businessName: 'Dup', email: reg.body.user.email, password: 'secret123' }).expect(409);
    await api(app).post('/v1/auth/login', { email: reg.body.user.email, password: 'wrong-pass' }).expect(401);
    const login = await api(app).post('/v1/auth/login', { email: reg.body.user.email, password: 'secret123' }).expect(200);
    const me = await api(app, login.body.accessToken).get('/v1/auth/me').expect(200);
    expect(me.body.business.name).toBe('Corner Cafe');
    expect(me.body.permissions.canAccessBackOffice).toBe(true);
    const ref = await api(app).post('/v1/auth/refresh', { refreshToken: login.body.refreshToken }).expect(200);
    expect(ref.body.accessToken).toBeDefined();
    await api(app).post('/v1/auth/refresh', { refreshToken: login.body.accessToken }).expect(401);
  });

  it('seeds defaults: tax rates, tenders, reasons, roles, location and device', async () => {
    const b = await setupBusiness(app);
    expect((await b.owner.get('/v1/TaxRate').expect(200)).body.length).toBeGreaterThanOrEqual(2);
    const tenders = (await b.owner.get('/v1/TenderType').expect(200)).body;
    expect(tenders.map((t: { classification: string }) => t.classification)).toEqual(expect.arrayContaining(['cash', 'card', 'other']));
    expect((await b.owner.get('/v1/RefundReason').expect(200)).body.some((r: { returnToStock: boolean }) => r.returnToStock)).toBe(true);
    expect((await b.owner.get('/v1/Role').expect(200)).body).toHaveLength(3);
    expect((await b.owner.get('/v1/Location').expect(200)).body).toHaveLength(1);
  });

  it('isolates tenants (business_id scoping)', async () => {
    const a = await setupBusiness(app);
    const b = await setupBusiness(app);
    const p = await a.owner.post('/v1/Product', { name: 'Secret Sauce', salePrice: 500 }).expect(201);
    await b.owner.get('/v1/Product/' + p.body.id).expect(404);
    await b.owner.put('/v1/Product/' + p.body.id, { name: 'Hacked' }).expect(404);
    await b.owner.del('/v1/Product/' + p.body.id).expect(404);
    expect((await b.owner.get('/v1/Product').expect(200)).body.find((x: { id: string }) => x.id === p.body.id)).toBeUndefined();
    // references into another tenant are rejected
    const catA = await a.owner.post('/v1/Category', { name: 'Hidden' }).expect(201);
    await b.owner.post('/v1/Product', { name: 'X', salePrice: 1, categoryId: catA.body.id }).expect(400);
  });

  it('manages products, categories, suppliers with business rules', async () => {
    const b = await setupBusiness(app);
    const channels = (await b.owner.get('/v1/OrderChannel').expect(200)).body;
    const cat = await b.owner.post('/v1/Category', { name: 'Drinks', buttonColour: '#0175A8', orderChannelIds: [channels[0].id], isWet: true, sortPosition: 2 }).expect(201);
    expect(cat.body.isWet).toBe(true);
    await b.owner.put('/v1/Category/' + cat.body.id, { parentId: cat.body.id }).expect(400);
    const sup = await b.owner.post('/v1/Supplier', { name: 'Acme Wholesale' }).expect(201);
    const prod = await b.owner
      .post('/v1/Product', { name: 'Cola', salePrice: 180, eatOutPrice: 150, costPrice: 60, barcode: '5000112637922', categoryId: cat.body.id, supplierId: sup.body.id, productType: 'standard' })
      .expect(201);
    expect(prod.body.saleTaxGroupId).toBeDefined();
    expect(prod.body.isSalePriceIncTax).toBe(true);
    await b.owner.post('/v1/Product', { name: 'Cola 2', salePrice: 180, barcode: '5000112637922' }).expect(409);
    await b.owner.post('/v1/Product', { name: 'Bad', salePrice: 1.5 }).expect(400);
    await b.owner.post('/v1/Product', { name: 'Bad', salePrice: 100, buttonColour: 'red' }).expect(400);
    // product type is immutable (BL036)
    const upd = await b.owner.put('/v1/Product/' + prod.body.id, { productType: 'weighed', salePrice: 199 }).expect(200);
    expect(upd.body.productType).toBe('standard');
    expect(upd.body.salePrice).toBe(199);
    // supplier linked to products cannot be deleted (BL051), category with products cannot be deleted
    await b.owner.del('/v1/Supplier/' + sup.body.id).expect(409);
    await b.owner.del('/v1/Category/' + cat.body.id).expect(409);
    expect((await b.owner.get('/v1/Product/Barcode/5000112637922').expect(200)).body.id).toBe(prod.body.id);
    const gen = await b.owner.post('/v1/Product', { name: 'No code', salePrice: 100 }).expect(201);
    const g = await b.owner.post('/v1/Product/GenerateBarcodes', { productIds: [gen.body.id] }).expect(200);
    expect(g.body.updated[0].barcode).toMatch(/^20\d{11}$/);
    // archive (soft delete)
    await b.owner.del('/v1/Product/' + gen.body.id).expect(200);
    expect((await b.owner.get('/v1/Product').expect(200)).body.find((x: { id: string }) => x.id === gen.body.id)).toBeUndefined();
  });

  it('validates tax groups (combined is US only) and tender types', async () => {
    const gb = await setupBusiness(app, 'GBP');
    const rates = (await gb.owner.get('/v1/TaxRate').expect(200)).body;
    await gb.owner.post('/v1/TaxGroup', { name: 'Combo', kind: 'combined', taxRateIds: rates.map((r: { id: string }) => r.id) }).expect(400);
    await gb.owner.post('/v1/TaxGroup', { name: 'Two', kind: 'standard', taxRateIds: rates.map((r: { id: string }) => r.id) }).expect(400);
    const us = await setupBusiness(app, 'USD');
    const city = await us.owner.post('/v1/TaxRate', { name: 'City', percentage: 2.5 }).expect(201);
    const usRates = (await us.owner.get('/v1/TaxRate').expect(200)).body;
    const combo = await us.owner.post('/v1/TaxGroup', { name: 'State+City', kind: 'combined', taxRateIds: [usRates[0].id, city.body.id] }).expect(201);
    expect(combo.body.taxRateIds).toHaveLength(2);
    const tt = await gb.owner.post('/v1/TenderType', { name: 'Gift voucher', classification: 'other', colour: '#D22377', tillOrder: 9, showInOtherTenders: true }).expect(201);
    expect(tt.body.showInOtherTenders).toBe(true);
    await gb.owner.post('/v1/TenderType', { name: 'Bad', classification: 'crypto' }).expect(400);
  });

  it('locations, devices and licence binding (F139, F140)', async () => {
    const b = await setupBusiness(app);
    const loc = await b.owner.post('/v1/Location', { name: 'Second shop', showTabs: true, numberOfTabs: 50, timeZone: 'Europe/London' }).expect(201);
    await b.owner.post('/v1/Location', { name: 'Too many tabs', numberOfTabs: 1000 }).expect(400);
    const dev = await b.owner.post('/v1/Device', { name: 'Bar till', locationId: loc.body.id, priceMode: 'eat_out', defaultDiningOption: 'take_away' }).expect(201);
    expect(dev.body.licenceKey).toMatch(/^[0-9A-F]{24}$/);
    expect(dev.body.licenceStatus).toBe('unbound');
    await b.owner.post('/v1/auth/devices/' + dev.body.id + '/activate', { fingerprint: 'terminal-AAAA' }).expect(200);
    // licence locks to the device (BL075)
    await b.owner.post('/v1/auth/devices/' + dev.body.id + '/activate', { fingerprint: 'terminal-BBBB' }).expect(409);
    await b.owner.post('/v1/Device/' + dev.body.id + '/unbind').expect(200);
    await b.owner.post('/v1/auth/devices/' + dev.body.id + '/activate', { fingerprint: 'terminal-BBBB' }).expect(200);
    // device without history can be deleted; location with devices cannot
    await b.owner.del('/v1/Location/' + loc.body.id).expect(409);
    await b.owner.del('/v1/Device/' + dev.body.id).expect(200);
  });

  it('staff PIN login and role permissions (F129, F130)', async () => {
    const b = await setupBusiness(app);
    const roles = (await b.owner.get('/v1/Role').expect(200)).body;
    const cashierRole = roles.find((r: { name: string }) => r.name.startsWith('Cashier'));
    const s = await b.owner.post('/v1/Staff', { name: 'Sam', roleId: cashierRole.id, hourlyRate: 1150 }).expect(201);
    expect(s.body.pinHash).toBeUndefined();
    const staffList = (await b.device.get('/v1/auth/till-staff').expect(200)).body;
    expect(staffList.map((x: { name: string }) => x.name)).toContain('Sam');
    // default PIN 1234 (BL069)
    await b.device.post('/v1/auth/staff-pin', { staffId: s.body.id, pin: '0000' }).expect(401);
    const ok = await b.device.post('/v1/auth/staff-pin', { staffId: s.body.id, pin: '1234' }).expect(200);
    const cashier = api(app, ok.body.accessToken);
    // cashier cannot use Back Office endpoints
    await cashier.post('/v1/Product', { name: 'Nope', salePrice: 1 }).expect(403);
    await b.owner.put('/v1/Staff/' + s.body.id, { pin: '12' }).expect(400);
    await b.owner.put('/v1/Staff/' + s.body.id, { pin: '9876' }).expect(200);
    await b.device.post('/v1/auth/staff-pin', { staffId: s.body.id, pin: '1234' }).expect(401);
    await b.device.post('/v1/auth/staff-pin', { staffId: s.body.id, pin: '9876' }).expect(200);
    // role permissions are normalised; unknown keys dropped
    const r = await b.owner.post('/v1/Role', { name: 'Trainee', permissions: { canAccessTill: true, hackTheWorld: true, maxRefundAmount: 500 } }).expect(201);
    expect(r.body.permissions.hackTheWorld).toBeUndefined();
    expect(r.body.permissions.maxRefundAmount).toBe(500);
    await b.owner.del('/v1/Role/' + cashierRole.id).expect(409);
    // device tokens cannot write
    await b.device.post('/v1/Product', { name: 'X', salePrice: 1 }).expect(403);
  });

  it('company details with tax display flags and receipt settings (F029, F064)', async () => {
    const b = await setupBusiness(app);
    const c = await b.owner.put('/v1/CompanyDetails', { taxNumber: 'GB123456789', showIncExcTaxOption: true, receiptSettings: { message: 'Thanks!', refundDays: 28, showTaxBreakdown: true, printBarcode: true } }).expect(200);
    expect(c.body.receiptSettings.refundDays).toBe(28);
    await b.owner.put('/v1/CompanyDetails', { receiptSettings: { logoUrl: 'data:image/png;base64,' + 'A'.repeat(120000) } }).expect(400);
    await b.owner.put('/v1/CompanyDetails', { receiptSettings: { refundDays: -1 } }).expect(400);
  });

  it('customers and customer types (F096)', async () => {
    const b = await setupBusiness(app);
    const types = (await b.owner.get('/v1/CustomerType').expect(200)).body;
    const c = await b.owner.post('/v1/Customer', { forename: 'Ada', surname: 'Lovelace', emailAddress: 'ada@example.com', customerTypeId: types[0].id, cardNumber: 'C-0001', marketingConsent: true }).expect(201);
    expect(c.body.signUpLocationId).toBeNull();
    await b.owner.post('/v1/Customer', { forename: 'Dup', cardNumber: 'C-0001' }).expect(409);
    const found = await b.till.get('/v1/Customer?search=lovelace').expect(200);
    expect(found.body).toHaveLength(1);
    await b.owner.put('/v1/Customer/' + c.body.id, { currentBalance: 99999 }).expect(200);
    expect((await b.owner.get('/v1/Customer/' + c.body.id)).body.currentBalance).toBe(0);
  });
});
