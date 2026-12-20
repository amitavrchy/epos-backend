import { Controller, Get } from '@nestjs/common';
import { StaffService } from './staff.service.js';

/** Staff records, roles, clock in/out and timesheets. */
@Controller('staff')
export class StaffController {
  constructor(private readonly service: StaffService) {}

  @Get()
  list() {
    return this.service.list();
  }

  @Get('_status')
  status() {
    return { module: 'staff', implemented: false };
  }
}
