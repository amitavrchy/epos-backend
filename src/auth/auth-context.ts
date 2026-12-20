import { createParamDecorator, type ExecutionContext, ForbiddenException, SetMetadata } from '@nestjs/common';
import type { PermissionFlag, Permissions } from './permissions.js';

export type TokenType = 'user' | 'staff' | 'device';

/** Authenticated caller, attached to every request by AuthGuard. */
export interface AuthContext {
  type: TokenType;
  businessId: string;
  siteId?:string;
  userId?: string;
  staffId?: string;
  staffName?: string;
  deviceId?: string;
  locationId?: string;
  isOwner?: boolean;
  permissions: Permissions;
}

export const IS_PUBLIC = 'epos:public';
export const TOKEN_TYPES = 'epos:tokenTypes';
export const PERMISSIONS = 'epos:permissions';

/** No authentication required. */
export const Public = () => SetMetadata(IS_PUBLIC, true);
/** Restrict which token types may call (default: user and staff). */
export const AllowTokens = (...types: TokenType[]) => SetMetadata(TOKEN_TYPES, types);
/** Require at least one of the given permission flags (BL093: enforced server-side). */
export const RequirePermission = (...flags: PermissionFlag[]) => SetMetadata(PERMISSIONS, flags);

export const Ctx = createParamDecorator((_: unknown, context: ExecutionContext): AuthContext => {
  const req = context.switchToHttp().getRequest<{ auth?: AuthContext }>();
  if (!req.auth) throw new ForbiddenException('not authenticated');
  return req.auth;
});

export function hasPermission(ctx: AuthContext, flag: PermissionFlag): boolean {
  return ctx.isOwner === true || ctx.permissions[flag] === true;
}

export function assertPermission(ctx: AuthContext, flag: PermissionFlag, what?: string): void {
  if (!hasPermission(ctx, flag)) throw new ForbiddenException('permission ' + flag + ' is required' + (what ? ' to ' + what : ''));
}
