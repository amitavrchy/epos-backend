import {Workforce,ClockTypes} from './workforce.js';
import { BadRequestException, ConflictException, Controller, Get, Module } from '@nestjs/common';
import { crudController } from '../common/crud.controller.js';
import { LocationDef, RoleDef, StaffDef } from '../common/entities.js';
import { hashSecret } from '../auth/crypto.js';
import { normalisePermissions, PERMISSION_FLAGS, PERMISSION_LIMITS } from '../auth/permissions.js';
import { Public } from '../auth/auth-context.js';

const RoleCrud = crudController({
  path: 'v1/Role',
  def: RoleDef,
  async beforeSave(_h, _ctx, body) {
    if (body.permissions !== undefined) body.permissions = normalisePermissions(body.permissions);
  },
  async beforeDelete(h, ctx, existing) {
    const [s] = await h.q.query('SELECT count(*)::int AS n FROM staff WHERE role_id = $1 AND business_id = $2', [existing.id, ctx.businessId]);
    if (s.n > 0) throw new ConflictException('role is assigned to staff');
    const [u] = await h.q.query('SELECT count(*)::int AS n FROM users WHERE role_id = $1 AND business_id = $2', [existing.id, ctx.businessId]);
    if (u.n > 0) throw new ConflictException('role is assigned to Back Office users');
  },
});

const PIN = /^\d{4,8}$/;

/** Staff users (F129). Numeric PIN defaults to 1234 (BL069) and is stored hashed. */
const StaffCrud = crudController({
  path: 'v1/Staff',
  def: StaffDef,
  refs: { roleId: RoleDef, mainLocationId: LocationDef, locationIds: LocationDef },
  filters: ['roleId', 'mainLocationId', 'isActive'],
  present: ({ pinHash: _p, swipeCardHash: _s, ...rest }) => rest,
  async beforeSave(_h, _ctx, body, existing) {
    const extra: Record<string, unknown> = {};
    if (body.pin !== undefined || !existing) {
      const pin = body.pin === undefined ? '1234' : String(body.pin);
      if (!PIN.test(pin)) throw new BadRequestException('pin must be 4-8 digits');
      extra.pin_hash = hashSecret(pin);
    }
    if (body.swipeCard !== undefined) extra.swipe_card_hash = body.swipeCard ? hashSecret(String(body.swipeCard)) : null;
    return extra;
  },
});

@Controller('v1/Permissions')
export class PermissionsController {
  /** Permission catalogue for the role editor. */
  @Public()
  @Get()
  list() {
    return { flags: PERMISSION_FLAGS, limits: PERMISSION_LIMITS };
  }
}

@Module({ controllers: [Workforce,ClockTypes,PermissionsController, RoleCrud, StaffCrud] })
export class StaffModule {}
