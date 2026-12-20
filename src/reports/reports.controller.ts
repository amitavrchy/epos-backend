import { Controller, Get } from '@nestjs/common';
import { ReportsService } from './reports.service.js';

/** Sales, product, staff and inventory reports. */
@Controller('reports')
export class ReportsController {
  constructor(private readonly service: ReportsService) {}

  @Get()
  list() {
    return this.service.list();
  }

  @Get('_status')
  status() {
    return { module: 'reports', implemented: false };
  }
}
