import { Body, Controller, Delete, Get, NotFoundException, Param, Put, Query } from '@nestjs/common';
import { PeripheralsService, type PeripheralConfig } from './peripherals.service.js';

@Controller('peripherals')
export class PeripheralsController {
  constructor(private readonly service: PeripheralsService) {}

  @Get()
  list(@Query('locationId') locationId?: string, @Query('tillId') tillId?: string) {
    return this.service.list({ locationId, tillId });
  }

  @Get(':id')
  get(@Param('id') id: string) {
    const p = this.service.get(id);
    if (!p) throw new NotFoundException('peripheral ' + id + ' not found');
    return p;
  }

  @Put(':id')
  save(@Param('id') id: string, @Body() body: PeripheralConfig) {
    return this.service.save({ ...body, id });
  }

  @Delete(':id')
  remove(@Param('id') id: string) {
    return { deleted: this.service.remove(id) };
  }
}
