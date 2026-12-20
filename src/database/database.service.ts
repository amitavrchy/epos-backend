import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import pg from 'pg';
import { MIGRATIONS } from './migrations.js';

export interface DatabaseStatus {
  configured: boolean;
  connected: boolean;
  driver: 'pg' | 'pglite' | 'none';
  migrated: boolean;
  error?: string;
}

export type Row = Record<string, any>;

/** Anything that can run a parameterised query (pool, transaction client, PGlite). */
export interface Queryable {
  query<T extends Row = Row>(sql: string, params?: unknown[]): Promise<T[]>;
}

interface Driver extends Queryable {
  exec(sql: string): Promise<void>;
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

// Return NUMERIC and BIGINT as JS numbers (values used here fit safely in doubles).
pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));
pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));

function pgDriver(url: string, logger: Logger): Driver {
  const pool = new pg.Pool({ connectionString: url, max: 10, connectionTimeoutMillis: 3000 });
  pool.on('error', (err) => logger.warn('idle client error: ' + err.message));
  return {
    async query(sql, params = []) {
      return (await pool.query(sql, params)).rows as any[];
    },
    async exec(sql) {
      await pool.query(sql);
    },
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn({ query: async (sql, params = []) => (await client.query(sql, params)).rows });
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

async function pgliteDriver(dataDir?: string): Promise<Driver> {
  // PGlite is a WASM build of PostgreSQL that runs in-process. It is used for tests and as an optional
  // local fallback (DB_DRIVER=pglite) when no PostgreSQL server is available.
  const { PGlite } = await import('@electric-sql/pglite');
  const db = new PGlite(dataDir);
  // Same NUMERIC / BIGINT parsing as the pg driver.
  const parsers = { 1700: (v: string) => Number(v), 20: (v: string) => Number(v) };
  await db.waitReady;
  // PGlite runs one statement at a time; serialise transactions through a simple mutex.
  let chain: Promise<unknown> = Promise.resolve();
  const lock = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn);
    chain = run.catch(() => undefined);
    return run;
  };
  const raw = async (sql: string, params: unknown[] = []): Promise<any[]> => (await db.query<Row>(sql, params as any[], { parsers })).rows;
  return {
    query: (sql, params = []) => lock(() => raw(sql, params)),
    async exec(sql) {
      await lock(() => db.exec(sql));
    },
    tx: (fn) =>
      lock(async () => {
        // Inside a transaction always use the provided Queryable; outer queries wait for the lock.
        await db.query('BEGIN');
        try {
          const result = await fn({ query: (sql, params = []) => raw(sql, params) as any });
          await db.query('COMMIT');
          return result;
        } catch (err) {
          await db.query('ROLLBACK').catch(() => undefined);
          throw err;
        }
      }),
    close: () => db.close(),
  };
}

/**
 * PostgreSQL access. Driver selection:
 * - DB_DRIVER=pglite: in-process PostgreSQL (PGLITE_DIR for a persistent directory, in-memory otherwise)
 * - otherwise DATABASE_URL through a pg connection pool.
 * The API starts even when the database is unreachable; /health reports the database state.
 * Schema migrations run automatically on startup (DB_MIGRATE=false disables this).
 */
@Injectable()
export class DatabaseService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DatabaseService.name);
  private driver?: Driver;
  private driverName: DatabaseStatus['driver'] = 'none';
  private migrated = false;
  private initPromise?: Promise<void>;

  async onModuleInit(): Promise<void> {
    await this.init().catch((err: Error) => this.logger.warn('database not ready: ' + err.message));
  }

  private init(): Promise<void> {
    this.initPromise ??= (async () => {
      if (process.env.DB_DRIVER === 'pglite') {
        this.driver = await pgliteDriver(process.env.PGLITE_DIR || undefined);
        this.driverName = 'pglite';
      } else if (process.env.DATABASE_URL) {
        this.driver = pgDriver(process.env.DATABASE_URL, this.logger);
        this.driverName = 'pg';
      }
      if (this.driver && process.env.DB_MIGRATE !== 'false') await this.migrate();
    })().catch((err) => {
      this.initPromise = undefined;
      throw err;
    });
    return this.initPromise;
  }

  private async ready(): Promise<Driver> {
    if (!this.driver || (!this.migrated && process.env.DB_MIGRATE !== 'false')) await this.init();
    if (!this.driver) throw new Error('database is not configured (set DATABASE_URL or DB_DRIVER=pglite)');
    return this.driver;
  }

  async migrate(): Promise<string[]> {
    const d = this.driver;
    if (!d) throw new Error('database is not configured');
    await d.exec('CREATE TABLE IF NOT EXISTS schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const done = new Set((await d.query<{ id: string }>('SELECT id FROM schema_migrations')).map((r) => r.id));
    const applied: string[] = [];
    for (const m of MIGRATIONS) {
      if (done.has(m.id)) continue;
      await d.tx(async (q) => {
        for (const stmt of splitSql(m.sql)) await q.query(stmt);
        await q.query('INSERT INTO schema_migrations (id) VALUES ($1)', [m.id]);
      });
      applied.push(m.id);
      this.logger.log('applied migration ' + m.id);
    }
    this.migrated = true;
    return applied;
  }

  async query<T extends Row = Row>(sql: string, params: unknown[] = []): Promise<T[]> {
    return (await this.ready()).query<T>(sql, params);
  }

  async one<T extends Row = Row>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    return (await this.query<T>(sql, params))[0];
  }

  async tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> {
    return (await this.ready()).tx(fn);
  }

  async status(): Promise<DatabaseStatus> {
    try {
      const d = await this.ready();
      await d.query('SELECT 1');
      return { configured: true, connected: true, driver: this.driverName, migrated: this.migrated };
    } catch (err) {
      return { configured: !!this.driver || !!process.env.DATABASE_URL, connected: false, driver: this.driverName, migrated: this.migrated, error: (err as Error).message };
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.driver?.close();
  }
}

/** Splits a migration into statements on semicolons at line ends (migrations avoid semicolons inside bodies). */
export function splitSql(sql: string): string[] {
  return sql
    .split(/;\s*(?:\r?\n|$)/)
    .map((s) => s.replace(/^\s*--.*$/gm, '').trim())
    .filter(Boolean);
}
