import { Controller, Get } from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';
import { Public } from '../auth/auth-context.js';

@Controller('health')
export class HealthController {
  constructor(private readonly db: DatabaseService) {}

  @Public()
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
