import { Controller, Get } from '@nestjs/common';
import { OrdersService } from './orders.service.js';

/** Hospitality orders, tables, kitchen routing and online orders (collection/delivery). */
@Controller('orders')
export class OrdersController {
  constructor(private readonly service: OrdersService) {}

  @Get()
  list() {
    return this.service.list();
  }

  @Get('_status')
  status() {
    return { module: 'orders', implemented: false };
  }
}
