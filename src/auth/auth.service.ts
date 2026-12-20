import {TOTP} from 'otpauth';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { DatabaseService, type Row } from '../database/database.service.js';
import { AuditService } from '../audit/audit.service.js';
import { isUuid, toApi } from '../common/entity.js';
import { seedBusinessDefaults } from '../setup/seed-defaults.js';
import type { AuthContext } from './auth-context.js';
import { hashSecret, jwtSecret, signJwt, verifyJwt, verifySecret } from './crypto.js';

const ACCESS_TTL = 60 * 60 * 8; // 8h Back Office session
const REFRESH_TTL = 60 * 60 * 24 * 30;
const STAFF_TTL = 60 * 60 * 12;
const DEVICE_TTL = 60 * 60 * 24 * 365;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface RegisterInput {
  businessName: string;
  email: string;
  password: string;
  name?: string;
  currency?: string;
}

@Injectable()
export class AuthService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  private tokens(user: Row) {
    const secret = jwtSecret();
    return {
      accessToken: signJwt({ sub: user.id, typ: 'user', bid: user.business_id }, secret, ACCESS_TTL),
      refreshToken: signJwt({ sub: user.id, typ: 'refresh', bid: user.business_id }, secret, REFRESH_TTL),
      expiresIn: ACCESS_TTL,
    };
  }

  /** Creates a business (tenant) with its owner login and default setup. */
  async register(input: RegisterInput) {
    const businessName = String(input?.businessName ?? '').trim();
    const email = String(input?.email ?? '').trim().toLowerCase();
    const password = String(input?.password ?? '');
    if (!businessName) throw new BadRequestException('businessName is required');
    if (!EMAIL.test(email)) throw new BadRequestException('a valid email is required');
    if (password.length < 8) throw new BadRequestException('password must be at least 8 characters');
    const currency = /^[A-Z]{3}$/.test(input.currency ?? '') ? input.currency! : 'GBP';
    if (await this.db.one('SELECT 1 FROM users WHERE lower(email) = $1', [email])) throw new ConflictException('email is already registered');
    const result = await this.db.tx(async (q) => {
      const [biz] = await q.query('INSERT INTO businesses (name, currency, email) VALUES ($1, $2, $3) RETURNING *', [businessName, currency, email]);
      const seeded = await seedBusinessDefaults(q, biz.id, { currency });
      const [user] = await q.query(
        'INSERT INTO users (business_id, email, name, password_hash, is_owner, role_id) VALUES ($1,$2,$3,$4,true,$5) RETURNING id, business_id, email, name, is_owner',
        [biz.id, email, input.name?.trim() || null, hashSecret(password), seeded.ownerRoleId],
      );
      return { biz, user, seeded };
    });
    return { ...this.tokens(result.user), user: toApi(result.user), business: toApi(result.biz), defaults: result.seeded };
  }

  /** Back Office email/password login. */
  async authenticator(ctx:AuthContext,password:string,code?:string){
    const user=await this.db.one('SELECT * FROM users WHERE id=$1 AND business_id=$2',[ctx.userId,ctx.businessId]);
    if(!user||!verifySecret(String(password??''),user.password_hash))throw new UnauthorizedException('Incorrect password');
    if(user.mfa_secret)throw new ConflictException('Authenticator is already active');
    if(!code){
      const otp=new TOTP({issuer:'Cloud Till',label:user.email});
      await this.db.query('UPDATE users SET pending_mfa=$2 WHERE id=$1 AND mfa_secret IS NULL',[user.id,otp.secret.base32]);
      return {uri:otp.toString()};
    }
    if(!user.pending_mfa||new TOTP({secret:user.pending_mfa}).validate({token:code,window:1})===null)throw new UnauthorizedException('Invalid authenticator code');
    const [ok]=await this.db.query('UPDATE users SET mfa_secret=pending_mfa,pending_mfa=NULL WHERE id=$1 AND pending_mfa=$2 AND mfa_secret IS NULL RETURNING id',[user.id,user.pending_mfa]);
    if(!ok)throw new ConflictException('Restart authenticator setup');
    return {enabled:true};
  }

  async login(emailRaw: string, password: string, code?:string) {
    const email = String(emailRaw ?? '').trim().toLowerCase();
    const user = await this.db.one(
      `SELECT u.*, b.name AS business_name, b.status AS business_status FROM users u JOIN businesses b ON b.id = u.business_id WHERE lower(u.email) = $1`,
      [email],
    );
    if (!user || !verifySecret(String(password ?? ''), user.password_hash)) throw new UnauthorizedException('invalid email or password');
    return this.session(user, code, false);
  }

  /**
   * Session for a user who has already proved who they are by another factor (F135 passkey, QR approval or
   * Google/Apple sign-in). Passkeys are phishing-resistant multi-factor credentials, so they skip the TOTP step;
   * the other methods still require the authenticator code when one is enrolled.
   */
  async sessionFor(userId: string, opts: { code?: string; strong?: boolean } = {}) {
    const user = await this.db.one(
      `SELECT u.*, b.name AS business_name, b.status AS business_status FROM users u JOIN businesses b ON b.id = u.business_id WHERE u.id = $1`,
      [userId],
    );
    if (!user) throw new UnauthorizedException('unknown user');
    return this.session(user, opts.code, opts.strong === true);
  }

  private async session(user: Row, code: string | undefined, strong: boolean) {
    if (!user.is_active || user.business_status !== 'active') throw new UnauthorizedException('account is disabled');
    if(user.mfa_secret && !strong){
      const otp=new TOTP({secret:user.mfa_secret});
      const timestamp=Date.now();
      const delta=otp.validate({token:String(code??''),timestamp,window:1});
      if(delta===null)throw new UnauthorizedException('Enter your current authenticator code');
      const step=otp.counter({timestamp})+delta;
      const [ok]=await this.db.query('UPDATE users SET mfa_step=$2 WHERE id=$1 AND (mfa_step IS NULL OR mfa_step<$2) RETURNING id',[user.id,step]);
      if(!ok)throw new UnauthorizedException('Wait for the next authenticator code');
    }
    return {
      ...this.tokens(user),
      user: { id: user.id, email: user.email, name: user.name, siteId:user.site_id,isOwner: user.is_owner },
      business: { id: user.business_id, name: user.business_name },
    };
  }

  async refresh(refreshToken: string) {
    const p = verifyJwt(String(refreshToken ?? ''), jwtSecret());
    if (!p || p.typ !== 'refresh') throw new UnauthorizedException('invalid refresh token');
    const user = await this.db.one('SELECT id, business_id, is_active FROM users WHERE id = $1 AND business_id = $2', [p.sub, p.bid]);
    if (!user?.is_active) throw new UnauthorizedException('user is not active');
    return this.tokens(user);
  }

  async me(ctx: AuthContext) {
    const business = toApi(await this.db.one('SELECT id, name, currency, plan FROM businesses WHERE id = $1', [ctx.businessId]));
    if (ctx.type === 'user') {
      const user = toApi(await this.db.one('SELECT id, email, name, is_owner FROM users WHERE id = $1', [ctx.userId]));
      return { type: ctx.type, user, business, permissions: ctx.permissions };
    }
    return { type: ctx.type, staffId: ctx.staffId, staffName: ctx.staffName, deviceId: ctx.deviceId, locationId: ctx.locationId, business, permissions: ctx.permissions };
  }

  /**
   * Binds a device licence to this browser/terminal (BL075: licence locks to a device).
   * Requires a Back Office user. Re-binding a licence bound to another terminal needs `unbind` first.
   */
  async activateDevice(ctx: AuthContext, deviceId: string, fingerprint: string) {
    if (!isUuid(deviceId)) throw new NotFoundException('device not found');
    const fp = String(fingerprint ?? '').trim();
    if (fp.length < 8 || fp.length > 200) throw new BadRequestException('fingerprint (8-200 chars) is required');
    const d = await this.db.one('SELECT * FROM devices WHERE id = $1 AND business_id = $2', [deviceId, ctx.businessId]);
    if (!d) throw new NotFoundException('device not found');
    if (!d.is_enabled) throw new ForbiddenException('device is disabled');
    if (d.licence_status === 'bound' && d.bound_fingerprint !== fp) {
      throw new ConflictException('licence is already bound to another terminal; unassign it in Back Office first');
    }
    await this.db.query(`UPDATE devices SET licence_status = 'bound', bound_fingerprint = $1, bound_at = coalesce(bound_at, now()) WHERE id = $2`, [fp, d.id]);
    await this.audit.log(ctx, { action: 'device.activate', entity: 'device', entityId: d.id });
    const token = signJwt({ sub: d.id, typ: 'device', bid: ctx.businessId, did: d.id, fp }, jwtSecret(), DEVICE_TTL);
    return { deviceToken: token, device: toApi({ ...d, licence_status: 'bound', bound_fingerprint: undefined }) };
  }

  /** Staff shown on the till login screen for this device's location. */
  async tillStaff(ctx: AuthContext) {
    const rows = await this.db.query(
      `SELECT id, name FROM staff WHERE business_id = $1 AND is_active
        AND (show_at_all_locations OR main_location_id = $2 OR $2 = ANY(location_ids)) ORDER BY name`,
      [ctx.businessId, ctx.locationId],
    );
    return rows.map((r) => toApi(r));
  }

  /** Staff swipe card login (F185): the card number is matched against the hashed card of active staff. */
  async staffCard(ctx: AuthContext, cardNumber: string, override?: OverrideRequest) {
    const card = String(cardNumber ?? '').trim();
    if (card.length < 4) throw new UnauthorizedException('invalid card');
    const rows = await this.db.query(
      `SELECT s.*, r.permissions FROM staff s JOIN roles r ON r.id = s.role_id WHERE s.business_id = $1 AND s.is_active AND s.swipe_card_hash IS NOT NULL`,
      [ctx.businessId],
    );
    const s = rows.find((r) => verifySecret(card, r.swipe_card_hash));
    if (!s) throw new UnauthorizedException('card not recognised');
    if (override) await this.logOverride(ctx, s, override);
    return this.issueStaffToken(ctx, s);
  }

  /** Till staff PIN login (S001). Returns a staff token bound to the device. */
  async staffPin(ctx: AuthContext, staffId: string, pin: string, override?: OverrideRequest) {
    if (!isUuid(staffId)) throw new UnauthorizedException('invalid staff or PIN');
    const s = await this.db.one(
      `SELECT s.*, r.permissions FROM staff s JOIN roles r ON r.id = s.role_id WHERE s.id = $1 AND s.business_id = $2 AND s.is_active`,
      [staffId, ctx.businessId],
    );
    if (!s || !verifySecret(String(pin ?? ''), s.pin_hash)) throw new UnauthorizedException('invalid staff or PIN');
    if (override) await this.logOverride(ctx, s, override);
    return this.issueStaffToken(ctx, s);
  }

  /** Manager override (F137, BL093): the approver must hold the permission; the approval is audited. */
  private async logOverride(ctx: AuthContext, approver: Row, o: OverrideRequest) {
    const perm = String(o?.permission ?? '');
    if (!perm || (approver.permissions ?? {})[perm] !== true) throw new ForbiddenException(approver.name + ' cannot approve ' + (perm || 'this action'));
    await this.audit.log({ ...ctx, staffId: approver.id }, {
      action: 'manager.override',
      entity: 'staff',
      entityId: approver.id,
      after: { permission: perm, action: o.action ?? null, requestedBy: isUuid(o.forStaffId) ? o.forStaffId : (ctx.staffId ?? null) },
    });
  }

  private issueStaffToken(ctx: AuthContext, s: Row) {
    const allowedHere = s.show_at_all_locations || s.main_location_id === ctx.locationId || (s.location_ids ?? []).includes(ctx.locationId);
    if (!allowedHere) throw new ForbiddenException('staff member is not assigned to this location');
    if (s.permissions?.canAccessTill !== true) throw new ForbiddenException('role has no till access');
    const token = signJwt({ sub: s.id, typ: 'staff', bid: ctx.businessId, did: ctx.deviceId, lid: ctx.locationId }, jwtSecret(), STAFF_TTL);
    return { accessToken: token, expiresIn: STAFF_TTL, staff: { id: s.id, name: s.name, roleId: s.role_id, isMinor: !!s.is_minor }, permissions: s.permissions };
  }
}

export interface OverrideRequest {
  permission: string;
  action?: string;
  forStaffId?: string;
}
