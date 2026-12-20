import { Controller, Get } from '@nestjs/common';
import { SalesService } from './sales.service.js';

/** Sales, transactions, tenders, refunds, held orders and end-of-day. */
@Controller('sales')
export class SalesController {
  constructor(private readonly service: SalesService) {}

  @Get()
  list() {
    return this.service.list();
  }

  @Get('_status')
  status() {
    return { module: 'sales', implemented: false };
  }
}
