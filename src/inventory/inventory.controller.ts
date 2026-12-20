import { Controller, Get } from '@nestjs/common';
import { InventoryService } from './inventory.service.js';

/** Stock levels, adjustments, purchase orders, suppliers and stock transfers. */
@Controller('inventory')
export class InventoryController {
  constructor(private readonly service: InventoryService) {}

  @Get()
  list() {
    return this.service.list();
  }

  @Get('_status')
  status() {
    return { module: 'inventory', implemented: false };
  }
}
