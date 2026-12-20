import { Controller, Get } from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';

@Controller('health')
export class HealthController {
  constructor(private readonly db: DatabaseService) {}

  @Get()
  async check() {
    const database = await this.db.status();
    return {
      status: 'ok',
      service: 'epos-backend',
      uptimeSec: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
      database,
    };
  }
}
