import { describe, expect, it } from 'vitest';
import { api, createApp, setupBusiness } from './helpers.js';

/** Later features: F032, F046, F047, F055, F059, F060, F062, F063, F101, F135, F181. */
describe('later features', () => {
  it('records standalone, offline and integrated card payments with PSP references, payouts and Payments Lite', async () => {
    const app = await createApp();
    try {
      const b = await setupBusiness(app);
      await b.till.post('/v1/end-of-day/' + b.deviceId + '/open', { float: 0 }).expect(201);
      const product = (await b.owner.post('/v1/Product', { name: 'Widget', salePrice: 1000 }).expect(201)).body;
      const sale = async () => (await b.till.post('/v1/Transaction', { lines: [{ productId: product.id, quantity: 1 }] }).expect(201)).body;
      const pay = (id: string, body: object) => b.till.post('/v1/transactions/' + id + '/pay', { amount: 1000, ...body });

      // F059 Standalone Payments tender is seeded and records provider 'standalone'.
      const standalone = (await pay((await sale()).id, { tenderTypeId: b.tender('Standalone Payments'), providerRef: 'AUTH123' }).expect(200)).body;
      expect(standalone.tenders[0]).toMatchObject({ provider: 'standalone', providerRef: 'AUTH123' });
      // F055 offline-queued integrated card payment stays pending until the terminal syncs.
      await pay((await sale()).id, { tenderTypeId: b.tender('Cash'), provider: 'queued-offline', providerRef: 'q-x' }).expect(400);
      await pay((await sale()).id, { tenderTypeId: b.tender('Integrated Card'), provider: 'queued-offline', providerRef: 'queue-1' }).expect(200);
      await pay((await sale()).id, { tenderTypeId: b.tender('Integrated Card'), provider: 'device-bridge', providerRef: 'mock_abc', last4: '4242' }).expect(200);
      let offline = (await b.owner.get('/v1/reports/offline-payments').expect(200)).body;
      expect(offline.totals).toMatchObject({ pending: 1000, declined: 0 });
      const sync = (await b.till.post('/v1/payments/offline-results', { results: [{ queueId: 'queue-1', status: 'declined' }] }).expect(200)).body;
      expect(sync.results[0]).toMatchObject({ status: 'declined', updated: true });
      expect((await b.till.post('/v1/payments/offline-results', { results: [{ queueId: 'queue-1', status: 'synced' }] }).expect(200)).body.results[0].updated).toBe(false);
      offline = (await b.owner.get('/v1/reports/offline-payments').expect(200)).body;
      expect(offline.totals).toMatchObject({ pending: 0, declined: 1000, merchantLoss: 1000 });

      // F063 payments report lists card payments with PSP references.
      const payments = (await b.owner.get('/v1/reports/payments').expect(200)).body;
      expect(payments.items.map((x: { pspReference: string }) => x.pspReference)).toEqual(expect.arrayContaining(['AUTH123', 'mock_abc', 'queue-1']));
      // F062 payouts: next-day needs USD; standard estimates exclude declined offline payments.
      await b.owner.put('/v1/CompanyDetails', { payoutSchedule: 'next_day' }).expect(400);
      await b.owner.put('/v1/CompanyDetails', { payoutAccountLast4: '12345' }).expect(400);
      await b.owner.put('/v1/CompanyDetails', { payoutAccountLast4: '6789' }).expect(200);
      const payouts = (await b.owner.get('/v1/reports/payouts').expect(200)).body;
      expect(payouts.schedule).toBe('standard');
      expect(payouts.items.reduce((a: number, x: { amount: number }) => a + x.amount, 0)).toBe(2000);
      expect(payouts.items[0].account).toBe('••••6789');

      // F060 Payments Lite disables integrated card tenders and keeps Standalone Payments.
      const lite = (await b.owner.post('/v1/payments/setup', { mode: 'lite' }).expect(200)).body;
      expect(lite.paymentsMode).toBe('lite');
      expect(lite.tenders.find((t: { isIntegrated: boolean }) => t.isIntegrated).isEnabled).toBe(false);
      expect(lite.tenders.find((t: { standalone: boolean }) => t.standalone).isEnabled).toBe(true);
      await pay((await sale()).id, { tenderTypeId: b.tender('Integrated Card') }).expect(400);
      expect((await b.owner.post('/v1/payments/setup', { mode: 'full' }).expect(200)).body.tenders.every((t: { isEnabled: boolean }) => t.isEnabled)).toBe(true);
    } finally {
      await app.close();
    }
  }, 60000);

  it('handles lottery payouts, tronc, DAVO set-aside, invoices and caller ID', async () => {
    const app = await createApp();
    try {
      const b = await setupBusiness(app);
      await b.till.post('/v1/end-of-day/' + b.deviceId + '/open', { float: 5000 }).expect(201);
      const lotto = (await b.owner.post('/v1/Product', { name: 'Scratchcard', salePrice: 200, lottery: true }).expect(201)).body;
      const customer = (await b.owner.post('/v1/Customer', { forename: 'Ana', surname: 'Bell', contactNumber: '07700 900123' }).expect(201)).body;

      // F047 lottery: payouts need the Lottery app, a ticket reference, and each ticket pays once.
      await b.till.post('/v1/end-of-day/' + b.deviceId + '/lottery-payout', { amount: 1000, ticket: 'TKT-0001' }).expect(400);
      await b.owner.post('/v1/AppInstall', { locationId: b.locationId, app: 'Lottery' }).expect(201);
      await b.till.post('/v1/end-of-day/' + b.deviceId + '/lottery-payout', { amount: 1000, ticket: '' }).expect(400);
      await b.till.post('/v1/end-of-day/' + b.deviceId + '/lottery-payout', { amount: 1000, ticket: 'TKT-0001' }).expect(201);
      await b.till.post('/v1/end-of-day/' + b.deviceId + '/lottery-payout', { amount: 1000, ticket: 'TKT-0001' }).expect(409);
      await b.owner.put('/v1/CompanyDetails', { tippingEnabled: true }).expect(200);
      const t = (await b.till.post('/v1/Transaction', { customerId: customer.id, lines: [{ productId: lotto.id, quantity: 2 }] }).expect(201)).body;
      await b.till.post('/v1/transactions/' + t.id + '/pay', { amount: 500, tip: 100, tenderTypeId: b.tender('Cash') }).expect(200);
      const summary = (await b.till.get('/v1/end-of-day/' + b.deviceId + '/summary').expect(200)).body;
      expect(summary.lotteryPayouts).toBe(-1000);
      expect(summary.expectedCash).toBe(5000 + 500 - 1000);
      const lottery = (await b.owner.get('/v1/reports/lottery').expect(200)).body;
      expect(lottery.totals).toEqual({ sales: 400, payouts: 1000 });

      // F046 tronc: nobody clocked in, so the pool goes equally to the staff who took tips.
      const tronc = (await b.owner.get('/v1/reports/tronc').expect(200)).body;
      expect(tronc.totals).toMatchObject({ tips: 100, pool: 100, distributed: 100 });
      expect(tronc.method).toBe('equal');

      // F032 DAVO set-aside only covers locations with the DAVO app.
      expect((await b.owner.get('/v1/reports/tax-set-aside').expect(200)).body.items).toEqual([]);
      await b.owner.post('/v1/AppInstall', { locationId: b.locationId, app: 'DAVO' }).expect(201);
      const davo = (await b.owner.get('/v1/reports/tax-set-aside').expect(200)).body;
      expect(davo.items).toHaveLength(1);
      expect(davo.items[0].setAside).toBe(davo.items[0].tax);

      // F101 invoices: numbered once per sale, not for sales without customers.
      const inv = (await b.owner.post('/v1/Transaction/' + t.id + '/invoice', {}).expect(201)).body;
      expect(inv.number).toBe('INV-000001');
      expect(inv.customer.forename).toBe('Ana');
      expect(inv.items[0]).toMatchObject({ name: 'Scratchcard', quantity: 2 });
      expect((await b.owner.post('/v1/Transaction/' + t.id + '/invoice', {}).expect(201)).body.id).toBe(inv.id);
      const receipt = (await b.till.get('/v1/Transaction/' + t.id + '/receipt').expect(200)).body;
      expect(JSON.stringify(receipt)).not.toContain('INV-000001');
      const anon = (await b.till.post('/v1/Transaction', { lines: [{ productId: lotto.id, quantity: 1 }] }).expect(201)).body;
      await b.till.post('/v1/transactions/' + anon.id + '/pay', { amount: 200, tenderTypeId: b.tender('Cash') }).expect(200);
      await b.owner.post('/v1/Transaction/' + anon.id + '/invoice', {}).expect(400);
      expect((await b.owner.get('/v1/invoices').expect(200)).body).toHaveLength(1);

      // F181 caller ID lookup is opt-in and matches national and international formats.
      await b.till.get('/v1/caller-id/lookup?number=%2B447700900123').expect(403);
      await b.owner.put('/v1/CompanyDetails', { callerIdEnabled: true }).expect(200);
      const call = (await b.till.get('/v1/caller-id/lookup?number=%2B447700900123').expect(200)).body;
      expect(call.customer).toMatchObject({ id: customer.id, forename: 'Ana' });
      expect(call.lastVisit).not.toBeNull();
      expect((await b.till.get('/v1/caller-id/lookup?number=0123').expect(200)).body.customer).toBeNull();
    } finally {
      await app.close();
    }
  }, 60000);

  it('supports QR login approval and guards passkey and SSO sign-in', async () => {
    const app = await createApp();
    try {
      const b = await setupBusiness(app);
      const anon = api(app);
      // F135 QR login: waiting -> approved by a signed-in user -> one-time session.
      const qr = (await anon.post('/v1/auth/qr/start').expect(200)).body;
      expect((await anon.post('/v1/auth/qr/' + qr.id + '/poll', { pollSecret: qr.pollSecret }).expect(200)).body.status).toBe('waiting');
      await anon.post('/v1/auth/qr/' + qr.id + '/poll', { pollSecret: 'wrong' }).expect(401);
      await b.owner.post('/v1/auth/qr/' + qr.id + '/approve').expect(200);
      await b.owner.post('/v1/auth/qr/' + qr.id + '/approve').expect(409);
      const session = (await anon.post('/v1/auth/qr/' + qr.id + '/poll', { pollSecret: qr.pollSecret }).expect(200)).body;
      expect(session.status).toBe('approved');
      expect(session.user.email).toBe(b.email);
      await api(app, session.accessToken).get('/v1/auth/me').expect(200);
      await anon.post('/v1/auth/qr/' + qr.id + '/poll', { pollSecret: qr.pollSecret }).expect(401);
      // Staff tokens cannot approve QR logins.
      const qr2 = (await anon.post('/v1/auth/qr/start').expect(200)).body;
      await b.till.post('/v1/auth/qr/' + qr2.id + '/approve').expect(403);

      // Passkeys: options are issued; forged responses and replays are refused.
      const reg = (await b.owner.post('/v1/auth/passkeys/register/options').expect(200)).body;
      expect(reg.rp.id).toBe('localhost');
      expect(reg.challenge).toBeTruthy();
      const opts = (await anon.post('/v1/auth/passkeys/login/options').expect(200)).body;
      const forged = { id: 'nope', rawId: 'nope', type: 'public-key', clientExtensionResults: {}, response: { clientDataJSON: 'e30', authenticatorData: 'AA', signature: 'AA' } };
      await anon.post('/v1/auth/passkeys/login', { challengeId: opts.challengeId, response: forged }).expect(401);
      await anon.post('/v1/auth/passkeys/login', { challengeId: opts.challengeId, response: forged }).expect(401);
      expect((await b.owner.get('/v1/auth/passkeys').expect(200)).body).toEqual([]);

      // SSO is hidden and refused until client IDs are configured.
      expect((await anon.get('/v1/auth/sso/config').expect(200)).body).toEqual({ google: null, apple: null });
      await anon.post('/v1/auth/sso/google', { idToken: 'x' }).expect(503);
      await anon.post('/v1/auth/sso/other', { idToken: 'x' }).expect(404);
    } finally {
      await app.close();
    }
  }, 60000);
});
