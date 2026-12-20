import type { INestApplication } from '@nestjs/common';
import { createApp, setupBusiness } from './helpers.js';

type Biz = Awaited<ReturnType<typeof setupBusiness>>;

async function open(b: Biz) {
  await b.till.post('/v1/end-of-day/' + b.deviceId + '/open', { float: 5000 }).expect(201);
}

describe('Phase 2: advanced catalogue and promotions', () => {
  let app: INestApplication;
  beforeAll(async () => {
    app = await createApp();
  }, 60000);
  afterAll(async () => {
    await app?.close();
  });

  it('validates promotions and applies BOGO, meal deals and percentage in sales (F021-F023)', async () => {
    const b = await setupBusiness(app);
    await open(b);
    const snacks = (await b.owner.post('/v1/Category', { name: 'Snacks' }).expect(201)).body;
    const mains = (await b.owner.post('/v1/Category', { name: 'Mains' }).expect(201)).body;
    const crisps = (await b.owner.post('/v1/Product', { name: 'Crisps', salePrice: 100, categoryId: snacks.id }).expect(201)).body;
    const sandwich = (await b.owner.post('/v1/Product', { name: 'Sandwich', salePrice: 400, categoryId: mains.id }).expect(201)).body;
    const cola = (await b.owner.post('/v1/Product', { name: 'Cola', salePrice: 200 }).expect(201)).body;

    await b.owner.post('/v1/Promotion', { name: 'Bad', promotionType: 'x_for_y', buyQuantity: 2, payQuantity: 2 }).expect(400);
    await b.owner.post('/v1/Promotion', { name: 'Bad', promotionType: 'percentage', percentage: 10, startTime: '25:00' }).expect(400);
    await b.owner.post('/v1/Promotion', { name: 'Bad', promotionType: 'meal_deal', price: 500, mealGroups: [{ name: 'x', quantity: 1 }] }).expect(400);
    await b.owner.post('/v1/Promotion', { name: 'Crisps BOGO', promotionType: 'x_for_y', buyQuantity: 2, payQuantity: 1, scope: 'product', productIds: [crisps.id], priority: 1 }).expect(201);
    await b.owner
      .post('/v1/Promotion', { name: 'Meal deal', promotionType: 'meal_deal', price: 500, priority: 2, mealGroups: [{ name: 'Main', quantity: 1, categoryIds: [mains.id] }, { name: 'Drink', quantity: 1, productIds: [cola.id] }] })
      .expect(201);

    const t = (
      await b.till
        .post('/v1/Transaction', { lines: [{ productId: crisps.id, quantity: 2 }, { productId: sandwich.id, quantity: 1 }, { productId: cola.id, quantity: 1 }] })
        .expect(201)
    ).body;
    expect(t.subtotal).toBe(200 + 400 + 200);
    expect(t.total).toBe(100 + 500);
    expect(t.promotions.map((p: { name: string }) => p.name).sort()).toEqual(['Crisps BOGO', 'Meal deal']);
    const crispsLine = t.items.find((i: { name: string }) => i.name === 'Crisps');
    expect(crispsLine.promotionDiscount).toBe(100);
    // removing the cola breaks the meal deal on the next save
    const keep = t.items.filter((i: { name: string }) => i.name !== 'Cola').map((i: { id: string; quantity: number }) => ({ id: i.id, quantity: Number(i.quantity) }));
    const t2 = (await b.till.put('/v1/Transaction/' + t.id, { lines: keep }).expect(200)).body;
    expect(t2.total).toBe(100 + 400);
    const receipt = (await b.till.get('/v1/Transaction/' + t.id + '/receipt?kind=bill').expect(200)).body;
    expect(receipt.discounts[0].name).toBe('Crisps BOGO');
    const pull = (await b.device.get('/v1/sync/pull').expect(200)).body;
    expect(pull.promotions).toHaveLength(2);
    expect(Array.isArray(pull.priceBands)).toBe(true);
  });

  it('prices from price bands by priority, device and explicit price (F025)', async () => {
    const b = await setupBusiness(app);
    await open(b);
    const beer = (await b.owner.post('/v1/Product', { name: 'Beer', salePrice: 500 }).expect(201)).body;
    const wine = (await b.owner.post('/v1/Product', { name: 'Wine', salePrice: 600 }).expect(201)).body;
    await b.owner.post('/v1/PriceBand', { name: 'Bad', startTime: '9am' }).expect(400);
    await b.owner.post('/v1/PriceBand',{name:'Other group',deviceGroup:'Outside',priority:1,adjustPercentage:-90}).expect(201);
    expect((await b.device.get('/v1/PriceSchedule/PriceBands').expect(200)).body[0].deviceGroup).toBe('Outside');
    const happy = (await b.owner.post('/v1/PriceBand', { name: 'Happy hour', priority: 1 }).expect(201)).body;
    await b.owner.put('/v1/PriceBand/' + happy.id + '/Prices', { prices: [{ productId: beer.id, price: 350 }] }).expect(200);
    await b.owner.post('/v1/PriceBand', { name: 'Uplift', priority: 20, adjustPercentage: 10 }).expect(201);
    await b.owner.post('/v1/PriceBand', { name: 'Other till', priority: 5, adjustPercentage: -50, deviceIds: [] }).expect(201);
    const prices = (await b.owner.get('/v1/PriceBand/' + happy.id + '/Prices').expect(200)).body;
    expect(prices[0].price).toBe(350);
    const t = (await b.till.post('/v1/Transaction', { lines: [{ productId: beer.id, quantity: 1 }, { productId: wine.id, quantity: 1 }] }).expect(201)).body;
    // "Other till" has no device filter so it applies to every till: priority 5 beats the 10% uplift for wine
    expect(t.items.find((i: { name: string }) => i.name === 'Beer').unitPrice).toBe(350);
    expect(t.items.find((i: { name: string }) => i.name === 'Wine').unitPrice).toBe(300);
    expect(t.items.find((i: { name: string }) => i.name === 'Beer').priceBandId).toBe(happy.id);
  });

  it('generates variants and archives the base (F074)', async () => {
    const b = await setupBusiness(app);
    const tee = (await b.owner.post('/v1/Product', { name: 'T-shirt', salePrice: 1500, barcode: '5000001' }).expect(201)).body;
    await b.owner.post('/v1/Product/' + tee.id + '/Variants', {}).expect(400);
    const r = (await b.owner.post('/v1/Product/' + tee.id + '/Variants', { sizes: ['S', 'M'], colours: ['Red', 'Blue'], prices: { 'M / Blue': 1600 } }).expect(201)).body;
    expect(r.variants).toHaveLength(4);
    expect(r.variants.map((v: { name: string }) => v.name)).toContain('T-shirt - S / Red');
    expect(r.variants.find((v: { name: string }) => v.name === 'T-shirt - M / Blue').salePrice).toBe(1600);
    expect((await b.owner.get('/v1/Product/' + tee.id).expect(200)).body.isArchived).toBe(true);
    const v = (await b.owner.get('/v1/Product/' + r.variants[0].id).expect(200)).body;
    expect(v.variantGroupId).toBe(tee.id);
    expect(v.variantGroupName).toBe('T-shirt');
    expect(v.barcode).toBeNull();
    const path='/v1/Product/'+v.id+'/GenerateBarcode';
    expect((await b.owner.post(path).expect(201)).body.barcode).toMatch(/^04\d{11}$/);
    await b.owner.post(path).expect(400);
  });

  it('moves master stock when a child sells; stock is only added to the master (F078)', async () => {
    const b = await setupBusiness(app);
    await open(b);
    const keg = (await b.owner.post('/v1/Product', { name: 'Lager keg (pints)', salePrice: 0, trackStock: true }).expect(201)).body;
    const pint = (await b.owner.post('/v1/Product', { name: 'Pint', salePrice: 500, masterProductId: keg.id, masterQuantity: 1 }).expect(201)).body;
    const half = (await b.owner.post('/v1/Product', { name: 'Half', salePrice: 260, masterProductId: keg.id, masterQuantity: 0.5 }).expect(201)).body;
    await b.owner.put('/v1/Product/' + keg.id, { masterProductId: pint.id }).expect(400);
    await b.owner.post('/v1/Inventory/' + keg.id + '/Update', { mode: 'add', quantity: 88 }).expect(200);
    await b.owner.post('/v1/Inventory/' + pint.id + '/Update', { mode: 'add', quantity: 5 }).expect(400);
    const t = (await b.till.post('/v1/Transaction', { lines: [{ productId: pint.id, quantity: 2 }, { productId: half.id, quantity: 1 }] }).expect(201)).body;
    await b.till.post('/v1/transactions/' + t.id + '/pay', { tenderTypeId: b.tender('Cash'), amount: t.total }).expect(200);
    const levels = (await b.owner.get('/v1/Inventory/stocks?locationId=' + b.locationId).expect(200)).body;
    expect(levels.items.find((i: { productId: string }) => i.productId === keg.id).currentStock).toBe(85.5);
  });

  it('records age verification results for the audit report (F087)', async () => {
    const b = await setupBusiness(app);
    const cat = (await b.owner.post('/v1/Category', { name: 'Alcohol', ageRestriction: 18 }).expect(201)).body;
    await open(b);
    await b.owner.put('/v1/CompanyDetails',{ageChecksEnabled:true}).expect(200);
    expect(cat.ageRestriction).toBe(18);
    const wine = (await b.owner.post('/v1/Product', { name: 'Wine', salePrice: 900, categoryId: cat.id }).expect(201)).body;
    await b.till.post('/v1/age-checks', { productId: wine.id, result: 'maybe' }).expect(400);
    const sale={clientRef:'age-test',lines:[{productId:wine.id,quantity:1}]};
    const check={productId:wine.id,saleRef:sale.clientRef,result:'verified',method:'dob'};
    await b.till.post('/v1/Transaction',sale).expect(409);
    await b.till.post('/v1/age-checks',{...check,dateOfBirth:'2000-02-31'}).expect(400);
    expect((await b.till.post('/v1/age-checks',{...check,dateOfBirth:new Date().toISOString().slice(0,10)}).expect(201)).body.ok).toBe(false);
    await b.till.post('/v1/Transaction',sale).expect(409);
    await b.till.post('/v1/age-checks',{...check,dateOfBirth:'1990-01-01'}).expect(201);
    await b.till.post('/v1/Transaction',{...sale,clientRef:'other'}).expect(409);
    await b.till.post('/v1/Transaction',sale).expect(201);
    const rows = (await b.owner.get('/v1/audit?action=age.*').expect(200)).body;
    const list = Array.isArray(rows) ? rows : rows.items;
    expect(list.map((r: { action: string }) => r.action).sort()).toEqual(['age.declined', 'age.verified']);
    expect(list.find((r: { action: string }) => r.action === 'age.verified').after.required).toBe(18);
  });
});
