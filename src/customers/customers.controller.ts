import { Controller, Get } from '@nestjs/common';
import { CustomersService } from './customers.service.js';

/** Customer records, loyalty, credit and addresses for delivery. */
@Controller('customers')
export class CustomersController {
  constructor(private readonly service: CustomersService) {}

  @Get()
  list() {
    return this.service.list();
  }

  @Get('_status')
  status() {
    return { module: 'customers', implemented: false };
  }
}
