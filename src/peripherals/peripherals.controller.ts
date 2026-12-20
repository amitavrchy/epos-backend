import { Body, Controller, Delete, Get, NotFoundException, Param, Put, Query } from '@nestjs/common';
import { AllowTokens, type AuthContext, Ctx, RequirePermission } from '../auth/auth-context.js';
import { PeripheralsService, type PeripheralConfig } from './peripherals.service.js';

@Controller(['peripherals', 'v1/peripherals'])
export class PeripheralsController {
  constructor(private readonly service: PeripheralsService) {}

  @Get()
  @AllowTokens('user', 'staff', 'device')
  list(@Ctx() ctx: AuthContext, @Query('locationId') locationId?: string, @Query('tillId') tillId?: string) {
    return this.service.list(ctx, { locationId, tillId });
  }

  @Get(':id')
  @AllowTokens('user', 'staff', 'device')
  async get(@Ctx() ctx: AuthContext, @Param('id') id: string) {
    const p = await this.service.get(ctx, id);
    if (!p) throw new NotFoundException('peripheral ' + id + ' not found');
    return p;
  }

  @Put(':id')
  @RequirePermission('canAccessBackOffice', 'isAdminOnTill')
  save(@Ctx() ctx: AuthContext, @Param('id') id: string, @Body() body: PeripheralConfig) {
    return this.service.save(ctx, { ...body, id });
  }

  @Delete(':id')
  @RequirePermission('canAccessBackOffice', 'isAdminOnTill')
  async remove(@Ctx() ctx: AuthContext, @Param('id') id: string) {
    return { deleted: await this.service.remove(ctx, id) };
  }
}
