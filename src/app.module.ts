import {EnterpriseModule} from './setup/enterprise.module.js'
import {IntegrationsModule} from './setup/integrations.module.js';
import {OnlineModule} from './hospitality/online.module.js';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { DatabaseModule } from './database/database.module.js';
import { AuditModule } from './audit/audit.service.js';
import { HealthModule } from './health/health.module.js';
import { AuthModule } from './auth/auth.module.js';
import { SetupModule } from './setup/setup.module.js';
import { CatalogueModule } from './catalogue/catalogue.module.js';
import { StaffModule } from './staff/staff.module.js';
import { CustomersModule } from './customers/customers.module.js';
import { SalesModule } from './sales/sales.module.js';
import { CashModule } from './cash/cash.module.js';
import { InventoryModule } from './inventory/inventory.module.js';
import { HospitalityModule } from './hospitality/hospitality.module.js';
import { PromotionsModule } from './promotions/promotions.module.js';
import { TillExtrasModule } from './hospitality/till-extras.module.js';
import { ReportsModule } from './reports/reports.module.js';
import { SyncModule } from './sync/sync.module.js';
import { PeripheralsModule } from './peripherals/peripherals.module.js';
import { PaymentsModule } from './payments/payments.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    DatabaseModule,
    AuditModule,
    HealthModule,
    AuthModule,
    SetupModule,IntegrationsModule,EnterpriseModule,
    CatalogueModule,
    StaffModule,
    CustomersModule,
    SalesModule,
    CashModule,
    InventoryModule,
    OnlineModule,HospitalityModule,
    TillExtrasModule,
    PromotionsModule,
    ReportsModule,
    SyncModule,
    PeripheralsModule,
    PaymentsModule,
  ],
})
export class AppModule {}
