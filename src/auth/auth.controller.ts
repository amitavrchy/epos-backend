import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { AllowTokens, type AuthContext, Ctx, Public } from './auth-context.js';
import { AuthService, type OverrideRequest, type RegisterInput } from './auth.service.js';

@Controller('v1/auth')
export class AuthController {
  constructor(private readonly service: AuthService) {}

  @Public()
  @Post('register')
  register(@Body() body: RegisterInput) {
    return this.service.register(body);
  }

  /** Back Office login. */
  @Public()
  @Post('login')
  @HttpCode(200)
  login(@Body() body: { email: string; password: string;code?:string }) {
    return this.service.login(body?.email, body?.password,body?.code);
  }

  @AllowTokens('user')
  @Post('authenticator')
  authenticator(@Ctx() ctx:AuthContext,@Body() body:{password:string;code?:string}){
    return this.service.authenticator(ctx,body.password,body.code);
  }

  @Public()
  @Post('refresh')
  @HttpCode(200)
  refresh(@Body() body: { refreshToken: string }) {
    return this.service.refresh(body?.refreshToken);
  }

  @AllowTokens('user', 'staff', 'device')
  @Get('me')
  me(@Ctx() ctx: AuthContext) {
    return this.service.me(ctx);
  }

  /** Binds a till licence to a terminal and returns a long-lived device token. */
  @AllowTokens('user')
  @Post('devices/:deviceId/activate')
  @HttpCode(200)
  activate(@Ctx() ctx: AuthContext, @Param('deviceId') deviceId: string, @Body() body: { fingerprint: string }) {
    return this.service.activateDevice(ctx, deviceId, body?.fingerprint);
  }

  /** Staff list for the till login screen. */
  @AllowTokens('device', 'staff')
  @Get('till-staff')
  tillStaff(@Ctx() ctx: AuthContext) {
    return this.service.tillStaff(ctx);
  }

  /** Till staff PIN login. Needs the device token. */
  @AllowTokens('device', 'staff')
  @Post('staff-card')
  @HttpCode(200)
  staffCard(@Ctx() ctx: AuthContext, @Body() body: { cardNumber: string; override?: OverrideRequest }) {
    return this.service.staffCard(ctx, body?.cardNumber, body?.override);
  }

  @AllowTokens('device', 'staff')
  @Post('staff-pin')
  @HttpCode(200)
  staffPin(@Ctx() ctx: AuthContext, @Body() body: { staffId: string; pin: string; override?: OverrideRequest }) {
    return this.service.staffPin(ctx, body?.staffId, body?.pin, body?.override);
  }
}
