import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { DatabaseService, Queryable, Row } from '../database/database.service.js';
import type { AuthContext } from '../auth/auth-context.js';

export type FieldType = 'string' | 'int' | 'money' | 'number' | 'bool' | 'uuid' | 'uuid[]' | 'json' | 'date' | 'enum' | 'colour';

export interface FieldDef {
  type: FieldType;
  required?: boolean;
  nullable?: boolean;
  max?: number;
  min?: number;
  values?: readonly string[];
  /** Cannot be changed after creation (e.g. product type, BL036). */
  immutable?: boolean;
  /** Not writable through the API. */
  readonly?: boolean;
  column?: string;
}

export interface EntityDef {
  table: string;
  name: string;
  fields: Record<string, FieldDef>;
  /** Column used for soft delete; rows with it set to true are hidden from lists. */
  softDelete?: string;
  orderBy?: string;
  /** Free-text search columns for ?search= */
  search?: string[];
}

export const snake = (s: string) => s.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase());
export const camel = (s: string) => s.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());

/** Converts a database row (snake_case) to an API object (camelCase). */
export function toApi<T = Row>(row: Row | undefined): T {
  if (!row) return row as T;
  const out: Row = {};
  for (const [k, v] of Object.entries(row)) out[camel(k)] = v instanceof Date ? v.toISOString() : v;
  return out as T;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);

function coerce(key: string, def: FieldDef, v: unknown): unknown {
  if (v === null || v === undefined || v === '') {
    if (def.type === 'string' && v === '') return def.required ? fail(key, 'is required') : null;
    return null;
  }
  switch (def.type) {
    case 'string':
    case 'colour': {
      if (typeof v !== 'string' && typeof v !== 'number') fail(key, 'must be a string');
      const s = String(v).trim();
      if (def.max && s.length > def.max) fail(key, 'must be at most ' + def.max + ' characters');
      if (def.type === 'colour' && !/^#[0-9a-fA-F]{6}$/.test(s)) fail(key, 'must be a hex colour like #0B5CAD');
      return s;
    }
    case 'int':
    case 'money': {
      const n = typeof v === 'string' ? Number(v) : v;
      if (typeof n !== 'number' || !Number.isInteger(n)) fail(key, def.type === 'money' ? 'must be an integer amount in minor units (cents)' : 'must be an integer');
      return range(key, def, n as number);
    }
    case 'number': {
      const n = typeof v === 'string' ? Number(v) : v;
      if (typeof n !== 'number' || !Number.isFinite(n)) fail(key, 'must be a number');
      return range(key, def, n as number);
    }
    case 'bool':
      if (typeof v === 'boolean') return v;
      if (v === 'true' || v === 'false') return v === 'true';
      return fail(key, 'must be a boolean');
    case 'uuid':
      if (!isUuid(v)) fail(key, 'must be a UUID');
      return v;
    case 'uuid[]':
      if (!Array.isArray(v) || !v.every(isUuid)) fail(key, 'must be an array of UUIDs');
      return v;
    case 'json':
      return JSON.stringify(v);
    case 'date':
      if (typeof v !== 'string' || Number.isNaN(Date.parse(v))) fail(key, 'must be a date');
      return v;
    case 'enum':
      if (typeof v !== 'string' || !def.values?.includes(v)) fail(key, 'must be one of ' + def.values?.join(', '));
      return v;
  }
}

function range(key: string, def: FieldDef, n: number) {
  if (def.min !== undefined && n < def.min) fail(key, 'must be >= ' + def.min);
  if (def.max !== undefined && n > def.max) fail(key, 'must be <= ' + def.max);
  return n;
}

function fail(key: string, msg: string): never {
  throw new BadRequestException(key + ' ' + msg);
}

/** Validates an API body against the entity fields and returns column => value. */
export function validate(def: EntityDef, body: Row, mode: 'create' | 'update'): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BadRequestException('body must be an object');
  const out: Record<string, unknown> = {};
  for (const [key, f] of Object.entries(def.fields)) {
    if (f.readonly) continue;
    const present = Object.prototype.hasOwnProperty.call(body, key);
    if (!present) {
      if (mode === 'create' && f.required) fail(key, 'is required');
      continue;
    }
    if (mode === 'update' && f.immutable) continue;
    const value = coerce(key, f, body[key]);
    if (value === null && f.required) fail(key, 'is required');
    out[f.column ?? snake(key)] = value;
  }
  return out;
}

export interface ListOptions {
  where?: Record<string, unknown>;
  search?: string;
  includeDeleted?: boolean;
  limit?: number;
  offset?: number;
}

/**
 * Generic tenant-scoped repository. Every query is filtered by business_id (BL084).
 */
export class EntityRepo {
  constructor(
    readonly db: DatabaseService,
    readonly def: EntityDef,
  ) {}

  /** Placeholder with a ::jsonb cast for JSON columns so both pg and PGlite receive the value as text. */
  private ph(col: string, n: number): string {
    const json = Object.entries(this.def.fields).some(([k, f]) => f.type === 'json' && (f.column ?? snake(k)) === col);
    return '$' + n + (json ? '::text::jsonb' : '');
  }

  async list(ctx: AuthContext, opts: ListOptions = {}, q: Queryable = this.db): Promise<Row[]> {
    const params: unknown[] = [ctx.businessId];
    const conds = ['business_id = $1'];
    if (this.def.softDelete && !opts.includeDeleted) conds.push(this.def.softDelete + ' = false');
    for (const [k, v] of Object.entries(opts.where ?? {})) {
      if (v === undefined) continue;
      params.push(v);
      conds.push(snake(k) + ' = $' + params.length);
    }
    if (opts.search && this.def.search?.length) {
      params.push('%' + opts.search.toLowerCase() + '%');
      conds.push('(' + this.def.search.map((c) => 'lower(coalesce(' + c + "::text,'')) LIKE $" + params.length).join(' OR ') + ')');
    }
    let sql = 'SELECT * FROM ' + this.def.table + ' WHERE ' + conds.join(' AND ') + ' ORDER BY ' + (this.def.orderBy ?? 'created_at');
    if (opts.limit) sql += ' LIMIT ' + Math.min(Math.max(1, Math.floor(opts.limit)), 1000);
    if (opts.offset) sql += ' OFFSET ' + Math.max(0, Math.floor(opts.offset));
    return (await q.query(sql, params)).map((r) => toApi(r));
  }

  async findRow(ctx: AuthContext, id: string, q: Queryable = this.db): Promise<Row | undefined> {
    if (!isUuid(id)) return undefined;
    const rows = await q.query('SELECT * FROM ' + this.def.table + ' WHERE id = $1 AND business_id = $2', [id, ctx.businessId]);
    return rows[0];
  }

  async get(ctx: AuthContext, id: string, q: Queryable = this.db): Promise<Row> {
    const row = await this.findRow(ctx, id, q);
    if (!row) throw new NotFoundException(this.def.name + ' ' + id + ' not found');
    return toApi(row);
  }

  async create(ctx: AuthContext, body: Row, extra: Record<string, unknown> = {}, q: Queryable = this.db): Promise<Row> {
    const values = { ...validate(this.def, body, 'create'), ...extra, business_id: ctx.businessId };
    const cols = Object.keys(values);
    const sql =
      'INSERT INTO ' + this.def.table + ' (' + cols.join(', ') + ') VALUES (' + cols.map((c, i) => this.ph(c, i + 1)).join(', ') + ') RETURNING *';
    try {
      const rows = await q.query(sql, Object.values(values));
      return toApi(rows[0]);
    } catch (err) {
      throw translateDbError(err);
    }
  }

  async update(ctx: AuthContext, id: string, body: Row, extra: Record<string, unknown> = {}, q: Queryable = this.db): Promise<Row> {
    const values: Record<string, unknown> = { ...validate(this.def, body, 'update'), ...extra };
    if (this.def.fields.updatedAt || 'updated_at' in values) values.updated_at = new Date().toISOString();
    if (!Object.keys(values).length) return this.get(ctx, id, q);
    const cols = Object.keys(values);
    const sql =
      'UPDATE ' + this.def.table + ' SET ' + cols.map((c, i) => c + ' = ' + this.ph(c, i + 3)).join(', ') + ' WHERE id = $1 AND business_id = $2 RETURNING *';
    if (!isUuid(id)) throw new NotFoundException(this.def.name + ' ' + id + ' not found');
    try {
      const rows = await q.query(sql, [id, ctx.businessId, ...Object.values(values)]);
      if (!rows[0]) throw new NotFoundException(this.def.name + ' ' + id + ' not found');
      return toApi(rows[0]);
    } catch (err) {
      throw translateDbError(err);
    }
  }

  async remove(ctx: AuthContext, id: string, q: Queryable = this.db): Promise<{ deleted: boolean }> {
    await this.get(ctx, id, q);
    try {
      if (this.def.softDelete) {
        await q.query('UPDATE ' + this.def.table + ' SET ' + this.def.softDelete + ' = true WHERE id = $1 AND business_id = $2', [id, ctx.businessId]);
      } else {
        await q.query('DELETE FROM ' + this.def.table + ' WHERE id = $1 AND business_id = $2', [id, ctx.businessId]);
      }
    } catch (err) {
      throw translateDbError(err);
    }
    return { deleted: true };
  }

  /** Ensures a referenced row exists in this tenant (foreign keys alone do not check tenancy). */
  async assertExists(ctx: AuthContext, id: unknown, q: Queryable = this.db): Promise<void> {
    if (id === null || id === undefined) return;
    const key = typeof id === 'string' ? id : JSON.stringify(id);
    if (!(await this.findRow(ctx, key, q))) throw new BadRequestException(this.def.name + ' ' + key + ' does not exist');
  }
}

export function translateDbError(err: unknown): unknown {
  const e = err as { code?: string; detail?: string; message?: string; constraint?: string };
  if (e?.code === '23505') return new ConflictException('duplicate value' + (e.constraint ? ' (' + e.constraint + ')' : ''));
  if (e?.code === '23503') return new ConflictException('record is referenced by other records or references a missing record');
  if (e?.code === '23514') return new BadRequestException('value violates a constraint' + (e.constraint ? ' (' + e.constraint + ')' : ''));
  return err;
}
