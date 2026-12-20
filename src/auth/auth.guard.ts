import { type CanActivate, type ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { DatabaseService } from '../database/database.service.js';
import { type AuthContext, IS_PUBLIC, PERMISSIONS, TOKEN_TYPES, type TokenType, hasPermission } from './auth-context.js';
import { jwtSecret, verifyJwt } from './crypto.js';
import { ALL_PERMISSIONS, normalisePermissions, type PermissionFlag } from './permissions.js';

/**
 * Global guard: verifies the bearer token, loads the caller (user / staff / device) scoped to its business,
 * then enforces @AllowTokens and @RequirePermission metadata. Permissions are read from the role on every
 * request so role changes apply immediately.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly db: DatabaseService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets)) return true;

    const req = context.switchToHttp().getRequest<{ headers: Record<string, string | undefined>; auth?: AuthContext }>();
    const header = req.headers['authorization'] ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token) throw new UnauthorizedException('missing bearer token');
    const payload = verifyJwt(token, jwtSecret());
    if (!payload || payload.typ === 'refresh') throw new UnauthorizedException('invalid or expired token');

    const auth = await this.load(payload.typ, payload);
    if(auth.siteId&&!this.reflector.getAllAndOverride<boolean>('siteSummary',targets))throw new ForbiddenException('Location summary access only')
    const allowed = this.reflector.getAllAndOverride<TokenType[]>(TOKEN_TYPES, targets) ?? ['user', 'staff'];
    if (!allowed.includes(auth.type)) throw new ForbiddenException('this endpoint is not available to ' + auth.type + ' tokens');
    const required = this.reflector.getAllAndOverride<PermissionFlag[]>(PERMISSIONS, targets);
    if (required?.length && !required.some((f) => hasPermission(auth, f))) {
      throw new ForbiddenException('permission ' + required.join(' or ') + ' is required');
    }
    req.auth = auth;
    return true;
  }

  private async load(typ: string, p: { sub: string; bid: string; did?: string; lid?: string }): Promise<AuthContext> {
    if (typ === 'user') {
      const u = await this.db.one(
        `SELECT u.id,u.site_id, u.is_owner, u.is_active, r.permissions FROM users u LEFT JOIN roles r ON r.id = u.role_id
          JOIN businesses b ON b.id = u.business_id WHERE u.id = $1 AND u.business_id = $2 AND b.status = 'active'`,
        [p.sub, p.bid],
      );
      if (!u || !u.is_active) throw new UnauthorizedException('user is not active');
      const permissions = u.is_owner ? { ...ALL_PERMISSIONS } : normalisePermissions(u.permissions);
      if (!u.is_owner && !permissions.canAccessBackOffice) throw new ForbiddenException('role has no Back Office access');
      return { type: 'user', businessId: p.bid, userId: u.id, siteId:u.site_id, isOwner: u.is_owner, permissions, locationId: p.lid };
    }
    if (typ === 'staff' || typ === 'device') {
      const d = await this.db.one('SELECT id, location_id, is_enabled FROM devices WHERE id = $1 AND business_id = $2', [p.did, p.bid]);
      if (!d || !d.is_enabled) throw new UnauthorizedException('device is disabled or unknown');
      if (typ === 'device') return { type: 'device', businessId: p.bid, deviceId: d.id, locationId: d.location_id, permissions: {} };
      const s = await this.db.one(
        'SELECT s.id, s.name, s.is_active, r.permissions FROM staff s JOIN roles r ON r.id = s.role_id WHERE s.id = $1 AND s.business_id = $2',
        [p.sub, p.bid],
      );
      if (!s || !s.is_active) throw new UnauthorizedException('staff member is not active');
      return {
        type: 'staff',
        businessId: p.bid,
        staffId: s.id,
        staffName: s.name,
        deviceId: d.id,
        locationId: d.location_id,
        permissions: normalisePermissions(s.permissions),
      };
    }
    throw new UnauthorizedException('unknown token type');
  }
}
