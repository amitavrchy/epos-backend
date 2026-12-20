import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { DatabaseModule } from './database/database.module.js';
import { HealthModule } from './health/health.module.js';
import { AuthModule } from './auth/auth.module.js';
import { ProductsModule } from './products/products.module.js';
import { InventoryModule } from './inventory/inventory.module.js';
import { SalesModule } from './sales/sales.module.js';
import { CustomersModule } from './customers/customers.module.js';
import { StaffModule } from './staff/staff.module.js';
import { ReportsModule } from './reports/reports.module.js';
import { OrdersModule } from './orders/orders.module.js';
import { PeripheralsModule } from './peripherals/peripherals.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    DatabaseModule,
    HealthModule,
    AuthModule,
    ProductsModule,
    InventoryModule,
    SalesModule,
    CustomersModule,
    StaffModule,
    ReportsModule,
    OrdersModule,
    PeripheralsModule,
  ],
})
export class AppModule {}
