import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { Pool } from 'pg';

export interface DatabaseStatus {
  configured: boolean;
  connected: boolean;
  error?: string;
}

/**
 * PostgreSQL access through a pg connection pool.
 * The API starts even when the database is unreachable; /health reports the database state.
 */
@Injectable()
export class DatabaseService implements OnModuleDestroy {
  private readonly logger = new Logger(DatabaseService.name);
  private pool?: Pool;

  private getPool(): Pool | undefined {
    if (!process.env.DATABASE_URL) return undefined;
    if (!this.pool) {
      this.pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10, connectionTimeoutMillis: 3000 });
      this.pool.on('error', (err) => this.logger.warn('idle client error: ' + err.message));
    }
    return this.pool;
  }

  async query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    const pool = this.getPool();
    if (!pool) throw new Error('DATABASE_URL is not configured');
    const result = await pool.query(sql, params);
    return result.rows as T[];
  }

  async status(): Promise<DatabaseStatus> {
    const pool = this.getPool();
    if (!pool) return { configured: false, connected: false };
    try {
      await pool.query('SELECT 1');
      return { configured: true, connected: true };
    } catch (err) {
      return { configured: true, connected: false, error: (err as Error).message };
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool?.end();
  }
}
