import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';

/** Boots the full API against an in-process PostgreSQL (PGlite) unless TEST_DATABASE_URL points at a real server. */
export async function createApp(): Promise<INestApplication> {
  if (process.env.TEST_DATABASE_URL) {
    process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
    delete process.env.DB_DRIVER;
  } else {
    process.env.DB_DRIVER = 'pglite';
    delete process.env.PGLITE_DIR;
  }
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication({ logger: ['error'] });
  configureApp(app);
  await app.init();
  return app;
}

export type Api = ReturnType<typeof api>;

export function api(app: INestApplication, token?: string) {
  const auth = (r: request.Test) => (token ? r.set('Authorization', 'Bearer ' + token) : r);
  const srv = app.getHttpServer();
  return {
    get: (url: string) => auth(request(srv).get('/api' + url)),
    post: (url: string, body?: object) => auth(request(srv).post('/api' + url)).send(body ?? {}),
    put: (url: string, body?: object) => auth(request(srv).put('/api' + url)).send(body ?? {}),
    patch: (url: string, body?: object) => auth(request(srv).patch('/api' + url)).send(body ?? {}),
    del: (url: string) => auth(request(srv).delete('/api' + url)),
  };
}

let counter = 0;

/** Registers a business and returns owner token plus default ids, with a till activated and Manager logged in. */
export async function setupBusiness(app: INestApplication, currency = 'GBP') {
  counter += 1;
  const email = 'owner' + counter + '-' + Date.now() + '@example.com';
  const reg = await api(app).post('/v1/auth/register', { businessName: 'Shop ' + counter, email, password: 'secret123', currency });
  if (reg.status !== 201) throw new Error('register failed: ' + JSON.stringify(reg.body));
  const owner = api(app, reg.body.accessToken);
  const { deviceId, locationId, managerStaffId } = reg.body.defaults;
  const act = await owner.post('/v1/auth/devices/' + deviceId + '/activate', { fingerprint: 'test-terminal-' + counter });
  if (act.status !== 200) throw new Error('activate failed: ' + JSON.stringify(act.body));
  const device = api(app, act.body.deviceToken);
  const pin = await device.post('/v1/auth/staff-pin', { staffId: managerStaffId, pin: '1234' });
  if (pin.status !== 200) throw new Error('pin failed: ' + JSON.stringify(pin.body));
  const till = api(app, pin.body.accessToken);
  const tenders = (await owner.get('/v1/TenderType')).body as Array<{ id: string; name: string }>;
  const tender = (name: string) => tenders.find((t) => t.name === name)!.id;
  return { email, owner, device, till, deviceId, locationId, managerStaffId, deviceToken: act.body.deviceToken as string, tender, ownerToken: reg.body.accessToken as string };
}

export async function staffLogin(app: INestApplication, deviceToken: string, staffId: string, pin: string) {
  const res = await api(app, deviceToken).post('/v1/auth/staff-pin', { staffId, pin });
  if (res.status !== 200) throw new Error('staff login failed: ' + JSON.stringify(res.body));
  return api(app, res.body.accessToken);
}
