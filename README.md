# epos-backend

Main API for the Epos clone. NestJS + TypeScript + PostgreSQL.

- Global prefix `/api`; `GET /api/health` reports service and database status (the API starts even if PostgreSQL is down).
- Domain modules: `auth`, `products`, `inventory`, `sales`, `customers`, `staff`, `reports`, `orders` (minimal placeholders returning empty lists).
- `peripherals` module: stores peripheral configuration per location/till (in memory for now) so tills and the back office can share device setup used by epos-device-integration.
- Docker Compose file for local PostgreSQL.

## Epos repositories

This project is split into separate repositories (no monorepo). They talk to each other over HTTP/WebSocket APIs only.

| Repository | Purpose | Default port |
| --- | --- | --- |
| epos-pos-frontend | Cashier till app for touch terminals, plus customer-facing screen at /customer-display | 5173 |
| epos-backoffice-frontend | Back office web app: products, inventory, staff, reports, devices, settings | 5174 |
| epos-backend | Main API (NestJS + PostgreSQL) | 4000 |
| epos-kitchen-display | Kitchen display screen for hospitality orders | 5175 |
| epos-online-ordering | Customer-facing online ordering for collection and delivery (Next.js) | 3000 |
| epos-device-integration | Local device bridge on the till machine: scanners, printers, cash drawer, scales, displays, kitchen routing, payment terminals | 4100 |

## Run

```bash
npm install
cp .env.example .env
docker compose up -d   # PostgreSQL on localhost:5432
npm run start:dev      # http://localhost:4000/api
npm run build
npm run lint
npm test
```

## Environment

| Variable | Default | Description |
| --- | --- | --- |
| PORT | 4000 | HTTP port |
| DATABASE_URL | postgres://epos:epos@localhost:5432/epos | PostgreSQL connection |
| CORS_ORIGINS | localhost 5173, 5174, 5175, 3000 | allowed browser origins |
| DEVICE_SERVICE_URL | http://localhost:4100 | local device bridge |

## API

| Method | Path | Description |
| --- | --- | --- |
| GET | /api/health | health + database status |
| GET | /api/products, /api/inventory, /api/sales, /api/customers, /api/staff, /api/reports, /api/orders, /api/auth | module placeholders |
| GET | /api/peripherals?locationId=&tillId= | list peripheral configuration |
| GET | /api/peripherals/:id | get one |
| PUT | /api/peripherals/:id | create/update peripheral configuration |
| DELETE | /api/peripherals/:id | delete |
