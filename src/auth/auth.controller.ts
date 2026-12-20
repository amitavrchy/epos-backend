import { Controller, Get } from '@nestjs/common';
import { AuthService } from './auth.service.js';

/** Login, PIN login for staff on the till, tokens/sessions and permissions. */
@Controller('auth')
export class AuthController {
  constructor(private readonly service: AuthService) {}

  @Get()
  list() {
    return this.service.list();
  }

  @Get('_status')
  status() {
    return { module: 'auth', implemented: false };
  }
}
