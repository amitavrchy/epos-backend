import {PaymentTools} from './payment-tools.js';
import { Module } from '@nestjs/common';
import { KitchenController, TransactionActionsController, TransactionController } from './sales.controller.js';
import { SalesService } from './sales.service.js';

@Module({
  controllers: [PaymentTools,TransactionController, TransactionActionsController, KitchenController],
  providers: [SalesService],
  exports: [SalesService],
})
export class SalesModule {}
