import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query, type Type } from '@nestjs/common';
import { DatabaseService, type Queryable, type Row } from '../database/database.service.js';
import { AuditService } from '../audit/audit.service.js';
import { AllowTokens, type AuthContext, Ctx, RequirePermission, type TokenType } from '../auth/auth-context.js';
import type { PermissionFlag } from '../auth/permissions.js';
import { EntityRepo, type EntityDef } from './entity.js';

export interface CrudHooks {
  /** Validate / enrich before insert or update; may return extra columns to write. */
  beforeSave?: (h: CrudHelpers, ctx: AuthContext, body: Row, existing?: Row) => Promise<Record<string, unknown> | void>;
  beforeDelete?: (h: CrudHelpers, ctx: AuthContext, existing: Row) => Promise<void>;
  /** Transform rows on output (e.g. hide secrets). */
  present?: (row: Row) => Row;
}

export interface CrudOptions extends CrudHooks {
  path: string;
  def: EntityDef;
  readTokens?: TokenType[];
  readPermission?: PermissionFlag[];
  writePermission?: PermissionFlag[];
  /** Body fields that reference other tenant entities; checked to belong to the same business. */
  refs?: Record<string, EntityDef>;
  /** Query parameters accepted as equality filters on list. */
  filters?: string[];
  audit?: boolean;
}

export interface CrudHelpers {
  db: DatabaseService;
  repo: EntityRepo;
  q: Queryable;
}

/**
 * Builds a REST controller (GET list, GET :id, POST, PUT :id, DELETE :id) for a tenant-scoped entity.
 * Reads default to any authenticated user/staff/device token; writes require Back Office access.
 */
export function crudController(opts: CrudOptions): Type<unknown> {
  const readTokens = opts.readTokens ?? ['user', 'staff', 'device'];
  const writePermission = opts.writePermission ?? ['canAccessBackOffice'];
  const present = opts.present ?? ((r: Row) => r);

  @Controller(opts.path)
  class GeneratedCrudController {
    readonly repo: EntityRepo;
    constructor(
      readonly db: DatabaseService,
      readonly audit: AuditService,
    ) {
      this.repo = new EntityRepo(db, opts.def);
    }

    async checkRefs(ctx: AuthContext, body: Row) {
      for (const [field, def] of Object.entries(opts.refs ?? {})) {
        const v = body?.[field];
        const ids = Array.isArray(v) ? v : [v];
        for (const id of ids) if (id !== undefined && id !== null && id !== '') await new EntityRepo(this.db, def).assertExists(ctx, id);
      }
    }

    @Get()
    @AllowTokens(...readTokens)
    @RequirePermission(...(opts.readPermission ?? []))
    async list(@Ctx() ctx: AuthContext, @Query() query: Record<string, string>) {
      const where: Record<string, unknown> = {};
      for (const f of opts.filters ?? []) if (query[f] !== undefined && query[f] !== '') where[f] = query[f] === 'true' ? true : query[f] === 'false' ? false : query[f];
      const rows = await this.repo.list(ctx, {
        where,
        search: query.search,
        includeDeleted: query.includeDeleted === 'true',
        limit: query.limit ? Number(query.limit) : undefined,
        offset: query.offset ? Number(query.offset) : undefined,
      });
      return rows.map(present);
    }

    @Get(':id')
    @AllowTokens(...readTokens)
    @RequirePermission(...(opts.readPermission ?? []))
    async get(@Ctx() ctx: AuthContext, @Param('id') id: string) {
      return present(await this.repo.get(ctx, id));
    }

    @Post()
    @AllowTokens('user', 'staff')
    @RequirePermission(...writePermission)
    async create(@Ctx() ctx: AuthContext, @Body() body: Row) {
      await this.checkRefs(ctx, body);
      return this.db.tx(async (q) => {
        const extra = (await opts.beforeSave?.({ db: this.db, repo: this.repo, q }, ctx, body)) ?? {};
        const row = await this.repo.create(ctx, body, extra, q);
        if (opts.audit !== false) await this.audit.log(ctx, { action: opts.def.name + '.create', entity: opts.def.name, entityId: row.id, after: present(row) }, q);
        return present(row);
      });
    }

    @Put(':id')
    @AllowTokens('user', 'staff')
    @RequirePermission(...writePermission)
    async update(@Ctx() ctx: AuthContext, @Param('id') id: string, @Body() body: Row) {
      await this.checkRefs(ctx, body);
      return this.db.tx(async (q) => {
        const existing = await this.repo.get(ctx, id, q);
        const extra = (await opts.beforeSave?.({ db: this.db, repo: this.repo, q }, ctx, body, existing)) ?? {};
        const row = await this.repo.update(ctx, id, body, extra, q);
        if (opts.audit !== false)
          await this.audit.log(ctx, { action: opts.def.name + '.update', entity: opts.def.name, entityId: id, before: present(existing), after: present(row) }, q);
        return present(row);
      });
    }

    @Delete(':id')
    @HttpCode(200)
    @AllowTokens('user', 'staff')
    @RequirePermission(...writePermission)
    async remove(@Ctx() ctx: AuthContext, @Param('id') id: string) {
      return this.db.tx(async (q) => {
        const existing = await this.repo.get(ctx, id, q);
        await opts.beforeDelete?.({ db: this.db, repo: this.repo, q }, ctx, existing);
        const result = await this.repo.remove(ctx, id, q);
        if (opts.audit !== false) await this.audit.log(ctx, { action: opts.def.name + '.delete', entity: opts.def.name, entityId: id, before: present(existing) }, q);
        return result;
      });
    }
  }
  Object.defineProperty(GeneratedCrudController, 'name', { value: opts.def.name.replace(/(^|_)(\w)/g, (_, __, c: string) => c.toUpperCase()) + 'CrudController' });
  return GeneratedCrudController;
}
